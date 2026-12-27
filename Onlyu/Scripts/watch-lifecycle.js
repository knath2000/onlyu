// Onlyu — watch-lifecycle.js
// Injection: document end, top YouTube frame only.
//
// Owns the long-lived watch document (Stage 2+): reports when YouTube's SPA router is ready,
// navigates between videos without reloading the document, reports the readiness stages the
// native shell uses to reveal the watch page, nudges autoplay once for a user/queue request,
// and keeps a dismissed-but-retained watch page silent.
//
// Native API (`window.__onlyuWatch`):
//   navigate(id, token)  SPA-navigate to /watch?v=id (replay when already current)
//   suspend()            pause playback and refuse it while the view is hidden
//   state()              diagnostics snapshot
(function () {
  'use strict';

  var VERSION = '0.3.1';
  var SCRIPT = 'watch-lifecycle';
  var VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
  var HARD_FALLBACK_MS = 2600;
  var AUTOPLAY_WINDOW_MS = 4500;
  var READY_TIMEOUT_MS = 9000;
  var BOOT_STALL_MS = 3000;

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuWatch) { return; }

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }
  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  var role = String(window.__onlyuRole || '');
  if (!role) {
    try { role = /^\/(watch|shorts)\b/.test(String(location.pathname || '')) ? 'watch' : 'browse'; } catch (e) { role = 'browse'; }
  }

  if (!onYouTubeHost() || !isTopFrame || role !== 'watch') {
    post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
    return;
  }

  var PERF = !!window.__onlyuWatchPerf;

  function nowMs() {
    try { return performance.now(); } catch (e) { return Date.now(); }
  }

  function hrefNow() {
    try { return String(location.origin || '') + String(location.pathname || '') + String(location.search || ''); } catch (e) { return String(location.href || ''); }
  }

  function routeVideoId() {
    try { return new URLSearchParams(location.search || '').get('v') || ''; } catch (e) { /* older WebKit */ }
    var match = String(location.href || '').match(/[?&]v=([A-Za-z0-9_-]{6,20})/);
    return match ? match[1] : '';
  }

  function isWatchRoute() {
    try { return /^\/watch\/?$/.test(String(location.pathname || '')); } catch (e) { return false; }
  }

  function perf(event, detail) {
    if (!PERF) { return; }
    log('info', 'perf ' + event + (detail ? ' ' + detail : ''));
  }

  // Keep these selectors aligned with queue-bridge.js: the watch player lives in a body-level
  // #player-container-id.sticky-player; hover-preview players must never count as the player.
  var PREVIEW_SELECTOR = 'ytm-video-preview, ytm-shorts-lockup-view-model, ytm-shorts-player, #shorts-player, ytd-video-preview, #video-preview-container, #video-preview-portal, #player-container-id:not(.sticky-player), ytm-reel-item-renderer';
  var PLAYER_SELECTOR = '#player-container-id.sticky-player #movie_player, ytm-watch #movie_player, ytd-watch-flexy #movie_player, ytd-app #movie_player';
  var TITLE_SELECTOR = 'ytm-slim-video-metadata-section-renderer, yt-compactify-video-action-bar-view-model, #title h1, h1.slim-video-information-title, ytm-watch h1, ytd-watch-metadata h1, ytd-video-primary-info-renderer h1';

  function matches(el, selector) {
    try { return !!(el && el.matches && el.matches(selector)); } catch (e) { return false; }
  }

  function closest(el, selector) {
    try { return el && el.closest ? el.closest(selector) : null; } catch (e) { return null; }
  }

  function getPlayer() {
    var list;
    try { list = document.querySelectorAll(PLAYER_SELECTOR); } catch (e) { list = []; }
    for (var i = 0; i < list.length; i++) {
      if (!closest(list[i], PREVIEW_SELECTOR)) { return list[i]; }
    }
    return null;
  }

  function getVideo() {
    var player = getPlayer();
    if (player) {
      try {
        var inside = player.querySelector('video.html5-main-video') || player.querySelector('video');
        if (inside) { return inside; }
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  function isMainVideo(target) {
    if (!target || String(target.tagName || '').toUpperCase() !== 'VIDEO') { return false; }
    if (closest(target, PREVIEW_SELECTOR)) { return false; }
    var player = getPlayer();
    if (!player) { return false; }
    var main = getVideo();
    return target === main || closest(target, '#movie_player') === player;
  }

  function playerVideoId() {
    var player = getPlayer();
    try {
      var data = player && player.getVideoData ? player.getVideoData() : null;
      var id = data && String(data.video_id || '');
      return id && VIDEO_ID_RE.test(id) ? id : '';
    } catch (e) { return ''; }
  }

  function watchChromePresent() {
    try {
      var watch = document.querySelector('ytm-watch, ytd-watch-flexy');
      var meta = document.querySelector(TITLE_SELECTOR);
      return !!(watch && meta);
    } catch (e) { return false; }
  }

  // YouTube builds the player from its own script and everything else (title, buttons, touch
  // controls) from a separate app script. A player alone does not mean the app part started.
  function appBooted() {
    if (routerReady || watchChromePresent()) { return true; }
    try {
      var controls = document.querySelector('#player-control-container');
      return !!(controls && controls.children && controls.children.length > 0);
    } catch (e) { return false; }
  }

  // No URLs: this goes into the copyable diagnostics log.
  function bootReport() {
    var appScript = 'unknown';
    try {
      var entries = performance.getEntriesByType('resource');
      appScript = 'not-downloaded';
      for (var i = 0; i < entries.length; i++) {
        if (/\/ytmweb\/_\/js\//.test(String(entries[i].name))) { appScript = 'downloaded'; break; }
      }
    } catch (e) { /* no Performance entries */ }
    var appChildren = -1;
    try {
      var app = document.querySelector('ytm-app');
      if (app) { appChildren = app.children.length; }
    } catch (e) { /* ignore */ }
    return 'readyState=' + document.readyState + ' routerReady=' + routerReady +
      ' ytm-app=' + appChildren + ' appScript=' + appScript;
  }

  // ===========================================================================
  // Shell readiness + route tracking
  // ===========================================================================

  var spaReady = false;
  var routerReady = false;
  var lastRouteId = '';

  function markSpaReady(reason) {
    if (spaReady) { return; }
    spaReady = true;
    post({ type: 'watchShell', state: 'ready', reason: reason, href: hrefNow() });
    perf('spa-ready', reason);
  }

  // Stronger readiness signal: YouTube actually fired a router/data event. This is emitted
  // even when the 900 ms settle fallback already marked spaReady, because the prewarmed home
  // shell needs proof that its SPA router is usable, not just that 900 ms elapsed.
  function markRouterReady(reason) {
    if (routerReady) { return; }
    routerReady = true;
    post({ type: 'watchShell', state: 'router', reason: reason, href: hrefNow() });
    perf('router-ready', reason);
  }

  function reportRoute(id) {
    if (!id || id === lastRouteId) { return; }
    lastRouteId = id;
    post({ type: 'watchRoute', videoId: id, href: hrefNow() });
    perf('route', id);
  }

  // ===========================================================================
  // Pending native navigation: readiness stages + one-shot autoplay
  // ===========================================================================

  var pending = null;
  var hidden = false;
  var hiddenPauseTimer = null;

  function stage(p, name, extra) {
    if (!p || p !== pending) { return; }
    post({
      type: 'watchStage',
      token: String(p.token || ''),
      videoId: p.id,
      stage: name,
      elapsedMs: Math.max(0, Math.round(nowMs() - p.startedAt))
    });
    perf(name, 'id=' + p.id + ' token=' + String(p.token || '').slice(0, 8) + ' t=' + Math.round(nowMs() - p.startedAt) + 'ms' + (extra ? ' ' + extra : ''));
  }

  function stageOnce(p, field, name) {
    if (!p || p === pending && p[field]) { return false; }
    p[field] = true;
    stage(p, name);
    return true;
  }

  function cancelPendingTimers(p) {
    if (!p) { return; }
    if (p.checkTimer) { clearTimeout(p.checkTimer); p.checkTimer = null; }
    if (p.playTimer) { clearTimeout(p.playTimer); p.playTimer = null; }
    if (p.timeoutTimer) { clearTimeout(p.timeoutTimer); p.timeoutTimer = null; }
    if (p.fallbackTimer) { clearTimeout(p.fallbackTimer); p.fallbackTimer = null; }
    if (p.bootTimer) { clearTimeout(p.bootTimer); p.bootTimer = null; }
  }

  function clearPending() {
    var old = pending;
    pending = null;
    if (old) { old.cancelled = true; cancelPendingTimers(old); }
  }

  function armFrame(p) {
    if (!p || p !== pending || p.frameSent) { return; }
    var video = getVideo();
    if (!video) { return; }
    if (p.frameArmedFor === p.token + ':' + (p.frameAttempt || 0)) { return; }
    p.frameAttempt = (p.frameAttempt || 0) + 1;
    p.frameArmedFor = p.token + ':' + p.frameAttempt;
    if (typeof video.requestVideoFrameCallback === 'function') {
      try {
        video.requestVideoFrameCallback(function () {
          if (p === pending && !p.frameSent) {
            p.frameSent = true;
            stage(p, 'frame');
          }
        });
        return;
      } catch (e) { /* fall through */ }
    }
    setTimeout(function () {
      if (p === pending && !p.frameSent) {
        p.frameSent = true;
        stage(p, 'frame');
      }
    }, 80);
  }

  function scheduleAutoplay(p, delay) {
    if (!p || p !== pending || p.cancelled || p.playStarted) { return; }
    if (nowMs() - p.startedAt > AUTOPLAY_WINDOW_MS) { return; }
    if (p.playTimer) { clearTimeout(p.playTimer); }
    p.playTimer = setTimeout(function () { autoplayAttempt(p); }, delay || 220);
  }

  function autoplayAttempt(p) {
    if (!p || p !== pending || p.cancelled || p.playStarted) { return; }
    if (nowMs() - p.startedAt > AUTOPLAY_WINDOW_MS) { return; }
    // The SPA route or player data can lag behind the navigation event. Keep polling inside
    // the short autoplay window instead of giving up on the first stale read.
    if (hidden || routeVideoId() !== p.id) { scheduleAutoplay(p, 180); return; }
    var dataId = playerVideoId();
    if (dataId && dataId !== p.id) { scheduleAutoplay(p, 180); return; }
    var player = getPlayer();
    var video = getVideo();
    if (!video) {
      scheduleAutoplay(p, 180);
      return;
    }
    if (!video.paused && !video.ended) {
      p.playStarted = true;
      return;
    }
    // Only nudge a video that has not started yet. Once it has played past the start, a
    // pause is treated as an intentional pause and is never overridden.
    if (!p.replay && Number(video.currentTime || 0) > 0.5) { return; }
    try {
      if (player && typeof player.playVideo === 'function') { player.playVideo(); }
      else if (typeof video.play === 'function') { video.play(); }
      p.playNudges = (p.playNudges || 0) + 1;
      perf('autoplay-nudge', 'id=' + p.id + ' n=' + p.playNudges);
    } catch (e) { /* ignore */ }
    if (!p.playStarted && (p.playNudges || 0) < 8) {
      scheduleAutoplay(p, 260);
    }
  }

  function scheduleReadiness(p, delay) {
    if (!p || p !== pending || p.cancelled) { return; }
    if (p.checkTimer) { clearTimeout(p.checkTimer); }
    p.checkTimer = setTimeout(function () { checkReadiness(p); }, delay || 110);
  }

  function checkReadiness(p) {
    if (!p || p !== pending || p.cancelled) { return; }
    var elapsed = nowMs() - p.startedAt;
    if (elapsed > READY_TIMEOUT_MS) {
      stage(p, 'failed', 'readiness timeout');
      return;
    }
    var id = routeVideoId();
    var dataId = playerVideoId();
    if (id !== p.id || (dataId && dataId !== p.id)) {
      // URL/player data often settle a few frames after the navigation event.
      scheduleReadiness(p, 110);
      return;
    }
    if (!p.routeSent) {
      reportRoute(id);
      stageOnce(p, 'routeSent', 'route');
    }
    var player = getPlayer();
    var video = getVideo();

    // UI stage: player + video + the watch chrome, with a time fallback for markup changes
    // once the app part is up. The native shell also has its own cap, so a selector miss can
    // never hold the cover.
    if (!p.uiSent && player && video && (watchChromePresent() || (elapsed > 1200 && appBooted()))) {
      if (stageOnce(p, 'uiSent', 'ui')) {
        // If playback is already running when the DOM becomes ready, record it now.
        if (!video.paused && !video.ended && Number(video.readyState || 0) >= 2) {
          stageOnce(p, 'playingSent', 'playing');
          armFrame(p);
        }
      }
    }

    if (p.playStarted) {
      stageOnce(p, 'playingSent', 'playing');
      armFrame(p);
    }
    if (p.uiSent && p.playingSent) { return; }
    scheduleReadiness(p, 110);
  }

  function armPending(p) {
    if (!p || p !== pending) { return; }
    autoplayAttempt(p);
    checkReadiness(p);
  }

  function onRouteReadyForPending(p, reason) {
    if (!p || p !== pending) { return; }
    reportRoute(routeVideoId());
    if (!p.routeSent) {
      p.routeSent = true;
      stage(p, 'route', reason || '');
    }
    armPending(p);
  }

  function begin(id, token, attachOnly, audible) {
    id = String(id || '');
    token = String(token || '');
    if (!VIDEO_ID_RE.test(id)) { return false; }
    hidden = false;
    try {
      var gate = window.__onlyuAudioGate;
      if (gate && audible) { gate.open(); } else if (gate) { gate.begin(token); }
    } catch (e) {}
    clearPending();
    var p = {
      id: id,
      token: token,
      startedAt: nowMs(),
      replay: false,
      attachOnly: !!attachOnly,
      uiSent: false,
      playingSent: false,
      frameSent: false
    };
    pending = p;

    // Full loads only: a retained page has already booted. Native reloads it once.
    if (attachOnly) {
      p.bootTimer = setTimeout(function () {
        if (p !== pending || p.cancelled || appBooted()) { return; }
        log('warn', 'boot stalled: ' + bootReport());
        stage(p, 'boot-stalled');
      }, BOOT_STALL_MS);
    }

    if (!document.body) {
      try { location.href = '/watch?v=' + encodeURIComponent(id); } catch (e) {}
      return true;
    }

    var currentId = routeVideoId();
    var player = getPlayer();
    var video = getVideo();
    if (isWatchRoute() && currentId === id) {
      // Replay via native/queue navigation seeks to the start. Attach after a normal document
      // load only arms readiness/autoplay for the route that is already being fetched.
      p.replay = !attachOnly;
      p.routeSent = true;
      stage(p, 'route', attachOnly ? 'attach' : 'replay');
      if (!attachOnly) {
        try {
          if (player && player.seekTo) { player.seekTo(0, true); player.playVideo(); }
          else if (video) { video.currentTime = 0; if (video.play) { video.play(); } }
        } catch (e) { /* autoplayAttempt will retry */ }
      }
      armPending(p);
      return true;
    }

    var anchor;
    try {
      anchor = document.createElement('a');
      anchor.setAttribute('href', '/watch?v=' + encodeURIComponent(id));
      anchor.setAttribute('rel', 'nofollow');
      anchor.setAttribute('aria-hidden', 'true');
      anchor.textContent = 'open';
      anchor.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
      document.body.appendChild(anchor);
      anchor.click();
    } catch (e) {
      try { location.href = '/watch?v=' + encodeURIComponent(id); } catch (e2) {}
      return true;
    }
    setTimeout(function () {
      try { if (anchor.parentNode) { anchor.parentNode.removeChild(anchor); } } catch (e) { /* ignore */ }
    }, 1500);

    // Start polling immediately in case m.youtube.com updates the URL via pushState
    // without dispatching yt-navigate-finish / yt-page-data-updated.
    scheduleReadiness(p, 110);

    // Hard-navigation fallback only when the SPA router did not even start a route change.
    p.fallbackTimer = setTimeout(function () {
      if (p !== pending || p.cancelled) { return; }
      if (routeVideoId() === id) { return; }
      p.fallbackSent = true;
      stage(p, 'fallback-hard');
      try { location.href = '/watch?v=' + encodeURIComponent(id); } catch (e) { /* ignore */ }
    }, HARD_FALLBACK_MS);

    p.timeoutTimer = setTimeout(function () {
      if (p !== pending || p.cancelled) { return; }
      if (!p.routeSent && routeVideoId() === id) {
        p.routeSent = true;
        stage(p, 'route', 'timeout');
      }
      if (!p.uiSent) { p.uiSent = true; stage(p, 'ui', 'timeout'); }
      stage(p, 'failed', 'navigation timeout');
    }, READY_TIMEOUT_MS);

    perf('navigate', 'id=' + id);
    return true;
  }

  // `audible`: native shows no loading cover, so nothing would release the audio later.
  function navigate(id, token, audible) { return begin(id, token, false, audible); }

  // Arm readiness/autoplay for a document that was already hard-loaded to this video.
  function attach(id, token, audible) { return begin(id, token, true, audible); }

  function suspend() {
    hidden = true;
    try { if (window.__onlyuAudioGate) { window.__onlyuAudioGate.begin('suspended'); } } catch (e) {}
    try { if (window.__onlyuFs && window.__onlyuFs.cancelSettingsRecovery) { window.__onlyuFs.cancelSettingsRecovery(); } } catch (e) {}
    clearPending();
    if (hiddenPauseTimer) { clearTimeout(hiddenPauseTimer); hiddenPauseTimer = null; }
    var pauseNow = function () {
      try {
        var player = getPlayer();
        var video = getVideo();
        if (player && typeof player.pauseVideo === 'function') { player.pauseVideo(); }
        if (video && typeof video.pause === 'function') { video.pause(); }
      } catch (e) { /* never break dismiss */ }
    };
    pauseNow();
    // YouTube can autoplay/advance during the first moments after a dismiss; keep it silent.
    hiddenPauseTimer = setTimeout(function () { if (hidden) { pauseNow(); } }, 180);
    setTimeout(function () { if (hidden) { pauseNow(); } }, 650);
    perf('suspend');
    return true;
  }

  // ===========================================================================
  // Events: SPA route, media readiness, hidden-view silence
  // ===========================================================================

  function handleRouteStart(reason) {
    if (pending && !pending.routeSent) {
      // The URL may not have changed yet at yt-navigate-start; do not mark the route seen.
      perf('route-start', reason || '');
    }
  }

  function handleRouteFinish(reason) {
    markSpaReady(reason || 'route-finish');
    markRouterReady(reason || 'route-finish');
    var id = routeVideoId();
    if (id) { reportRoute(id); }
    if (pending) { onRouteReadyForPending(pending, reason || 'route-finish'); }
  }

  function handlePageDataUpdated(reason) {
    markSpaReady(reason || 'page-data');
    markRouterReady(reason || 'page-data');
    if (pending) { onRouteReadyForPending(pending, reason || 'page-data'); }
  }

  // The router event m.youtube.com fires (no yt-* ones were seen, 2026-12-26). It only vouches for the
  // prewarmed home page: a directly loaded video keeps its settle timer and boot check, and
  // routes are left to polling, since a late event can belong to the previous page.
  function handleStateNavigateEnd() {
    if (isWatchRoute()) { return; }
    markSpaReady('state-navigateend');
    markRouterReady('state-navigateend');
  }

  function handleMediaEvent(event) {
    var target = event && event.target;
    if (!isMainVideo(target)) { return; }
    if (hidden) {
      try { target.pause(); } catch (e) { /* ignore */ }
      return;
    }
    if (!pending) { return; }
    var type = String(event.type || '');
    if (type === 'play' || type === 'playing' || type === 'loadeddata') {
      var id = routeVideoId();
      if (id !== pending.id || (playerVideoId() && playerVideoId() !== pending.id)) { return; }
      if (!target.paused && !target.ended && Number(target.readyState || 0) >= 2) {
        pending.playStarted = true;
        if (pending.playTimer) { clearTimeout(pending.playTimer); pending.playTimer = null; }
        if (!pending.routeSent) {
          onRouteReadyForPending(pending, 'media');
        }
        stageOnce(pending, 'playingSent', 'playing');
        armFrame(pending);
      }
    }
  }

  function handleUserPause(event) {
    var target = event && event.target;
    if (!pending || !isMainVideo(target)) { return; }
    // A pause after playback actually began belongs to the user/YouTube: never undo it.
    // Readiness polling keeps running (the page still needs to be revealed normally).
    if (pending.playStarted && Number(target.currentTime || 0) > 0.5) { pending.playStarted = true; }
  }

  function registerOn(target, type, fn, capture) {
    try { if (target && target.addEventListener) { target.addEventListener(type, fn, !!capture); } } catch (e) { /* ignore */ }
  }

  registerOn(document, 'yt-navigate-start', function () { handleRouteStart('document'); }, true);
  registerOn(window, 'yt-navigate-start', function () { handleRouteStart('window'); }, true);
  registerOn(document, 'yt-navigate-finish', function () { handleRouteFinish('document'); }, true);
  registerOn(window, 'yt-navigate-finish', function () { handleRouteFinish('window'); }, true);
  registerOn(document, 'yt-page-data-updated', function () { handlePageDataUpdated('page-data'); }, true);
  registerOn(window, 'yt-page-data-updated', function () { handlePageDataUpdated('page-data'); }, true);
  registerOn(window, 'state-navigateend', handleStateNavigateEnd, true);
  registerOn(document, 'play', handleMediaEvent, true);
  registerOn(document, 'playing', handleMediaEvent, true);
  registerOn(document, 'loadeddata', handleMediaEvent, true);
  registerOn(document, 'pause', handleUserPause, true);
  registerOn(document, 'popstate', function () {
    if (pending) { onRouteReadyForPending(pending, 'popstate'); }
  }, true);

  // Initial watch document: YouTube fires yt-navigate-finish after its first route. The
  // timeout covers builds/shells that do not emit it; a synthetic /watch anchor then either
  // SPA-navigates or falls back to a normal document load.
  var initialId = routeVideoId();
  if (initialId && isWatchRoute()) { lastRouteId = initialId; }
  setTimeout(function () { markSpaReady('initial-settle'); }, 900);

  window.__onlyuWatch = {
    version: VERSION,
    navigate: navigate,
    attach: attach,
    suspend: suspend,
    state: function () {
      return {
        version: VERSION,
        spaReady: spaReady,
        routerReady: routerReady,
        hidden: hidden,
        routeVideoId: routeVideoId(),
        href: hrefNow(),
        pending: pending ? {
          id: pending.id,
          token: pending.token,
          elapsedMs: Math.max(0, Math.round(nowMs() - pending.startedAt)),
          routeSent: !!pending.routeSent,
          uiSent: !!pending.uiSent,
          playingSent: !!pending.playingSent,
          frameSent: !!pending.frameSent
        } : null
      };
    }
  };

  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
})();
