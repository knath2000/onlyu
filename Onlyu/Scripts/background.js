// Onlyu — background.js
// Injection: document start, all frames, page world.
// Spec: docs/USERSCRIPTS.md §2.
//
// Goal: YouTube's page keeps playing when the app is backgrounded or the screen locks.
//   1. Visibility spoof: the page always believes it is visible and focused.
//   2. Background cycle: Swift calls leaveForeground() from willResignActiveNotification —
//      while the video is still on screen — which snapshots whether it was playing. Later
//      swallowed lifecycle events (visibilitychange / pagehide / freeze / blur) keep that
//      snapshot instead of overwriting it with "not playing" after the system pauses.
//   3. Pause safety net: a pause within 2 s of leaving the foreground is undone (play now
//      and again after 250 ms). A later pause (e.g. from the lock screen) is left alone.
//   4. Native API on window.__onlyuBg: leaveForeground(), enterForeground(), resume(),
//      isPlaying(), resumeAfterInterruption().
(function () {
  'use strict';

  var VERSION = '0.3.0';

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: 'background', level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuBg) { return; }

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }

  var bg = { version: VERSION };
  window.__onlyuBg = bg;

  // Passive in non-YouTube frames and in sub-frames: only the top YouTube frame decides
  // playback/visibility, so embeds and iframes cannot fight the main player.
  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  if (!onYouTubeHost() || !isTopFrame) {
    post({ type: 'scriptInstalled', script: 'background', version: VERSION });
    return;
  }

  var RESUME_WINDOW_MS = 2000;        // a pause within 2 s of leaving foreground is undone
  var RESUME_CALL_WINDOW_MS = 6000;   // native resume() calls are honoured for 6 s
  var TRANSITION_PAUSE_TOLERANCE_MS = 150; // pause this close to leaveForeground counts as the system pause

  var inBackgroundCycle = false;
  var hiddenAt = 0;
  var wasPlaying = false;
  var lastPauseAt = 0;

  function currentVideo() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function isPlaying(video) {
    return !!video && !video.paused && !video.ended;
  }

  function tryPlay(video) {
    try {
      if (!video || !video.paused || video.ended) { return false; }
      var promise = video.play();
      if (promise && promise.catch) { promise.catch(function () {}); }
      return true;
    } catch (e) {
      return false;
    }
  }

  // ===========================================================================
  // 1. Visibility spoof — only if the native properties are configurable.
  // ===========================================================================

  function defineValue(target, prop, value) {
    try {
      var descriptor = Object.getOwnPropertyDescriptor(target, prop);
      if (descriptor && descriptor.configurable === false) { return false; }
      Object.defineProperty(target, prop, { configurable: true, get: function () { return value; } });
      return true;
    } catch (e) {
      return false;
    }
  }

  var proto = null;
  try { proto = Document.prototype; } catch (e) { proto = null; }
  if (proto) {
    defineValue(proto, 'hidden', false);
    defineValue(proto, 'webkitHidden', false);
    defineValue(proto, 'visibilityState', 'visible');
    defineValue(proto, 'webkitVisibilityState', 'visible');
    try {
      Object.defineProperty(proto, 'hasFocus', {
        configurable: true,
        writable: true,
        value: function () { return true; }
      });
    } catch (e) {}
  } else {
    log('warn', 'Document.prototype unavailable; visibility spoof skipped');
  }

  // ===========================================================================
  // 2. Background cycle — snapshot taken while the app is still on screen.
  // ===========================================================================

  function startCycle() {
    hiddenAt = Date.now();
    wasPlaying = isPlaying(currentVideo());
    inBackgroundCycle = true;
    return wasPlaying;
  }

  /**
   * Called from Swift on willResignActiveNotification, before iOS backgrounds the app and
   * pauses the video. This is the authoritative "was it playing when the user left?" snapshot.
   */
  bg.leaveForeground = function () {
    var now = Date.now();
    if (!inBackgroundCycle || now - hiddenAt > RESUME_CALL_WINDOW_MS) {
      return startCycle();
    }
    // A swallowed lifecycle event may already have opened the cycle (and seen the system
    // pause). willResignActive fires while the app is still on screen, so re-check now.
    if (!wasPlaying) {
      wasPlaying = isPlaying(currentVideo());
      // The system pause that comes with leaving the foreground can land just before this
      // call. Treat a pause from the last moment as part of the transition, not a user pause.
      if (!wasPlaying && lastPauseAt && now - lastPauseAt <= TRANSITION_PAUSE_TOLERANCE_MS) {
        wasPlaying = true;
      }
    }
    return wasPlaying;
  };

  /** Called from Swift when the app becomes active again (or after a transient inactive state). */
  bg.enterForeground = function () {
    inBackgroundCycle = false;
    hiddenAt = 0;
    wasPlaying = false;
    return true;
  };

  // Swallow lifecycle events before YouTube's listeners see them. Capture phase on window
  // and document; registered at document start, so before any listener YouTube adds later.
  function swallow(event) {
    if (!inBackgroundCycle) { startCycle(); }
    // Within an ongoing cycle keep the snapshot from leaveForeground / cycle start:
    // a later system pause must not turn wasPlaying into false.
    try { event.stopImmediatePropagation(); } catch (e) {}
  }

  var SWALLOWED_EVENTS = ['visibilitychange', 'webkitvisibilitychange', 'pagehide', 'freeze', 'blur'];
  for (var i = 0; i < SWALLOWED_EVENTS.length; i++) {
    var type = SWALLOWED_EVENTS[i];
    try { window.addEventListener(type, swallow, true); } catch (e) {}
    try { document.addEventListener(type, swallow, true); } catch (e) {}
  }

  // ===========================================================================
  // 3. Pause safety net — if the video pauses within 2 s of leaving the foreground
  //    (WebKit or the page pausing it for any reason), call play() immediately and once
  //    more after 250 ms. Pauses later than that (e.g. from the lock screen) are left alone.
  // ===========================================================================

  try {
    document.addEventListener('pause', function (event) {
      var target = event && event.target;
      if (!target || target.tagName !== 'VIDEO') { return; }
      if (target !== currentVideo()) { return; }

      lastPauseAt = Date.now();
      if (!inBackgroundCycle || !wasPlaying) { return; }
      if (lastPauseAt - hiddenAt > RESUME_WINDOW_MS) { return; }

      tryPlay(target);
      setTimeout(function () { tryPlay(target); }, 250);
    }, true);
  } catch (e) {
    log('warn', 'pause safety net failed: ' + e);
  }

  // ===========================================================================
  // 4. Native API
  // ===========================================================================

  /**
   * Called from Swift on didEnterBackgroundNotification (retried at cumulative
   * 0.15 / 0.5 / 1.0 / 1.8 / 3.0 / 4.5 s). Only undoes a pause that belongs to the
   * foreground→background transition; a later user pause is respected.
   */
  bg.resume = function () {
    try {
      var video = currentVideo();
      if (!video || isPlaying(video) || video.ended) { return false; }
      if (!inBackgroundCycle || !wasPlaying) { return false; }
      if (!hiddenAt || Date.now() - hiddenAt > RESUME_CALL_WINDOW_MS) { return false; }
      // A pause well after leaving the foreground was the user's decision (lock screen etc.).
      if (lastPauseAt && lastPauseAt - hiddenAt > RESUME_WINDOW_MS) { return false; }
      return tryPlay(video);
    } catch (e) {
      return false;
    }
  };

  /** True while the main video is actively playing (used by Swift at interruption start). */
  bg.isPlaying = function () {
    try { return isPlaying(currentVideo()); } catch (e) { return false; }
  };

  /**
   * Called from Swift after an audio-session interruption ends with `.shouldResume`,
   * and only if `isPlaying()` was true when the interruption began.
   */
  bg.resumeAfterInterruption = function () {
    try {
      var video = currentVideo();
      if (!video || isPlaying(video) || video.ended) { return false; }
      return tryPlay(video);
    } catch (e) {
      return false;
    }
  };

  post({ type: 'scriptInstalled', script: 'background', version: VERSION });
})();
