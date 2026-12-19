// Onlyu — background.js
// Injection: document start, all frames, page world.
// Spec: docs/USERSCRIPTS.md §2.
//
// Goal: YouTube's page keeps playing when the app is backgrounded or the screen locks.
//   1. Visibility spoof: the page always believes it is visible and focused.
//   2. Swallow lifecycle events (visibilitychange / pagehide / freeze / blur) before
//      YouTube's own listeners run, recording whether a video was playing at hide time.
//   3. Pause safety net: if the video is paused within 2 s of hiding, call play() again.
//   4. Native API on window.__onlyuBg: resume(), isPlaying(), resumeAfterInterruption()
//      (called from Swift on didEnterBackground and audio-session interruptions).
(function () {
  'use strict';

  var VERSION = '0.2.0';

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

  var RESUME_WINDOW_MS = 2000;        // pause safety net: only within 2 s of hiding
  var RESUME_CALL_WINDOW_MS = 4000;   // native resume(): only within 4 s of hiding

  var hiddenAt = 0;
  var wasPlaying = false;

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
  // 2. Swallow lifecycle events before YouTube's listeners see them.
  //    Capture phase on window and document; registered at document start, so these
  //    run before any listener YouTube adds later.
  // ===========================================================================

  function swallow(event) {
    hiddenAt = Date.now();
    wasPlaying = isPlaying(currentVideo());
    try { event.stopImmediatePropagation(); } catch (e) {}
  }

  var SWALLOWED_EVENTS = ['visibilitychange', 'webkitvisibilitychange', 'pagehide', 'freeze', 'blur'];
  for (var i = 0; i < SWALLOWED_EVENTS.length; i++) {
    var type = SWALLOWED_EVENTS[i];
    try { window.addEventListener(type, swallow, true); } catch (e) {}
    try { document.addEventListener(type, swallow, true); } catch (e) {}
  }

  // ===========================================================================
  // 3. Pause safety net — if the video pauses within 2 s of hiding (WebKit or the page
  //    pausing it for any reason), call play() immediately and once more after 250 ms.
  //    Pauses later than that (e.g. from the lock screen) are left alone.
  // ===========================================================================

  try {
    document.addEventListener('pause', function (event) {
      var target = event && event.target;
      if (!target || target.tagName !== 'VIDEO') { return; }
      if (target !== currentVideo()) { return; }
      if (!wasPlaying || !hiddenAt || Date.now() - hiddenAt > RESUME_WINDOW_MS) { return; }

      tryPlay(target);
      setTimeout(function () { tryPlay(target); }, 250);
    }, true);
  } catch (e) {
    log('warn', 'pause safety net failed: ' + e);
  }

  // ===========================================================================
  // 4. Native API
  // ===========================================================================

  /** Called from Swift on didEnterBackgroundNotification (retried at 0.15/0.5/1.2/2.5 s). */
  bg.resume = function () {
    try {
      var video = currentVideo();
      if (!video || isPlaying(video) || video.ended) { return false; }
      if (!wasPlaying) { return false; }
      if (!hiddenAt || Date.now() - hiddenAt > RESUME_CALL_WINDOW_MS) { return false; }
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
