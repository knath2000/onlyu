// Onlyu — fullscreen.js
// Injection: document start, all frames, page world.
// Spec: docs/USERSCRIPTS.md §3.
//
// Goal: a working fullscreen button on iPhone (routes the Fullscreen API to
// video.webkitEnterFullscreen(), which opens iOS's native fullscreen player with PiP + AirPlay),
// and a working Picture-in-Picture button in YouTube's standard player controls (to the left of
// the CC button) whose PiP window is not immediately closed again by YouTube's player.
//
// v0.2.0 (Phase 4):
//   - Fullscreen API restoration (document.fullscreenEnabled, requestFullscreen, exitFullscreen).
//   - Strip disablePictureInPicture / controlsList "nopictureinpicture" from every video.
//   - PiP helpers window.__onlyuFs.enterFullscreen() / enterPiP().
//   - In-player PiP button inserted immediately before YouTube's CC button
//     (.ytp-subtitles-button) in the player control bar, re-inserted on re-render.
//   - PiP guard: YouTube's player exits PiP as soon as it starts (it reacts to the
//     webkitpresentationmodechanged / enterpictureinpicture event and calls
//     webkitSetPresentationMode("inline")). Those entry events are swallowed at capture
//     phase and programmatic inline exits are refused while Onlyu's PiP is active. When the
//     user closes PiP / returns from PiP the mode becomes inline again, the guard clears and
//     YouTube's exit event is allowed through so the watch page restores normally.
// v0.2.1 (app v0.5.1): the mobile watch page draws its top-right controls (autoplay toggle,
//         CC, gear) with different markup than the desktop player, so the CC lookup missed
//         and the button was never inserted. The CC button is now found by visibility + text
//         "CC" / aria-label, with the class selectors as extra candidates; the icon is built
//         with createElementNS (no innerHTML / Trusted Types issues); styling is self-
//         contained; and there is a positioned overlay fallback in the player if no control
//         anchor exists. The autoplay toggle is left untouched.
// v0.2.2 (app v0.5.2): v0.2.1 still missed the mobile CC control (custom element, not
//         button[role]/ytp-subtitles-button) and fell back to a fixed overlay that sat on
//         top of the autoplay toggle. The CC control is now found by scanning every element
//         in the player for visible "CC" text / caption aria-label / subtitle class and
//         walking up to the control-sized clickable box; the button is inserted as a real
//         sibling immediately before it (row reflows; autoplay toggle stays in place) with
//         smaller 40 px / 24 px styling and explicit gaps. The overlay fallback (only when
//         no CC exists at all) sits top-left so it never covers autoplay.
// v0.2.3 (app v0.5.3): the mobile top bar lays out the autoplay toggle independently of the
//         CC/gear controls, so inserting the PiP button before CC made it collide with the
//         autoplay toggle (user screenshot). After inserting, fullscreen.js now measures the
//         PiP button's on-screen rect, finds any same-row control to its left that overlaps
//         or sits closer than 10 px (the autoplay toggle), and shifts that control left by
//         the overlap + gap using the CSS `translate` property. It re-checks on every sweep,
//         so it stays spaced after re-renders without moving YouTube's controls in the DOM.
// v0.2.5 (app v0.9.3): shared top-controls layer for the embedded (in-page) player. The
//         mobile web watch page hides its top bar with the player autohide state, so a tap
//         on autoplay, CC, settings, the PiP button or the chevron was hit-tested to the
//         video surface (the player showed its scrub bar / pause / skip overlay and the
//         control's own click never ran). fullscreen.js now pins each top-row control in
//         place over the video (inline !important left/top/z-index 2147483000 inside a
//         layer stacking context; YouTube's own top bar hidden), marks them with
//         data-onlyu-top-kind, and pops the row back on a capture-phase press. A tap on the
//         video surface hides the row for that touch and leaves YouTube's tap handling
//         untouched. Logs `hit test (placed): … hit=self|…` and `press target=…` to
//         Diagnostics. The native fullscreen path (webkitEnterFullscreen) is unchanged.
// v0.2.4 (app v0.7.0): reduced main-thread work during playback. DOM mutations only check
//         that the button is still placed (no layout measurement); spacing/layout runs on the
//         2 s sweep and on explicit navigation/play events; the broad `querySelectorAll('*')`
//         fallback is throttled; allowPiP scans are throttled. Behaviour is unchanged.
(function () {
  'use strict';

  var VERSION = '0.2.5';

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: 'fullscreen', level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuFs && window.__onlyuFs.__installed) { return; }

  var fs = { version: VERSION, __installed: true };
  window.__onlyuFs = fs;

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }

  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  // Announce in every frame; only the top YouTube frame drives fullscreen/PiP/controls.
  if (!onYouTubeHost() || !isTopFrame) {
    post({ type: 'scriptInstalled', script: 'fullscreen', version: VERSION });
    return;
  }

  // ===========================================================================
  // Shared helpers
  // ===========================================================================

  var PIP_BUTTON_ATTR = 'data-onlyu-pip-button';
  var STYLE_ID = 'onlyu-pip-style';
  var MAIN_VIDEO_SELECTOR = '#movie_player video.html5-main-video, #movie_player video, video.html5-main-video, video';

  function isVideo(el) {
    return !!el && el.tagName === 'VIDEO';
  }

  function mainVideo() {
    try {
      return document.querySelector('#movie_player video.html5-main-video') ||
        document.querySelector('#movie_player video') ||
        document.querySelector('video.html5-main-video') ||
        document.querySelector('video');
    } catch (e) { return null; }
  }

  function presentationMode(video) {
    if (!video) { return ''; }
    try {
      if (typeof video.webkitPresentationMode === 'string') { return video.webkitPresentationMode; }
    } catch (e) {}
    return '';
  }

  function isInPiP(video) {
    if (!video) { return false; }
    var mode = presentationMode(video);
    if (mode === 'picture-in-picture' || mode === 'minimized') { return true; }
    try { return document.pictureInPictureElement === video; } catch (e) { return false; }
  }

  function describeVideo(video) {
    if (!video) { return 'video=no'; }
    var mode = presentationMode(video) || '-';
    return 'mode=' + mode +
      ' paused=' + String(!!video.paused) +
      ' pip=' + String(isInPiP(video)) +
      ' disablePiP=' + String(!!video.disablePictureInPicture);
  }

  /** Make sure YouTube cannot opt the video out of PiP. */
  function allowPiP(video) {
    if (!isVideo(video)) { return; }
    try { if (video.disablePictureInPicture) { video.disablePictureInPicture = false; } } catch (e) {}
    try {
      if (video.hasAttribute && video.hasAttribute('disablePictureInPicture')) {
        video.removeAttribute('disablePictureInPicture');
      }
      if (video.hasAttribute && video.hasAttribute('disablepictureinpicture')) {
        video.removeAttribute('disablepictureinpicture');
      }
    } catch (e) {}
    try {
      var list = video.getAttribute && video.getAttribute('controlsList');
      if (list && /nopictureinpicture/i.test(list)) {
        video.setAttribute('controlsList', list.replace(/\s*\bnopictureinpicture\b\s*/ig, ' ').replace(/^\s+|\s+$/g, ''));
      }
    } catch (e) {}
  }

  function allowPiPAll() {
    var videos;
    try { videos = document.querySelectorAll('video'); } catch (e) { videos = []; }
    for (var i = 0; i < videos.length; i++) { allowPiP(videos[i]); }
  }

  // ===========================================================================
  // 1. Fullscreen API restoration (iPhone has no element Fullscreen API)
  // ===========================================================================

  var fullscreenVideo = null;

  function realFullscreenAvailable() {
    try {
      return !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
    } catch (e) { return false; }
  }

  function enterNativeFullscreen(video) {
    if (!video) { return false; }
    allowPiP(video);
    try {
      if (typeof video.webkitEnterFullscreen === 'function') {
        video.webkitEnterFullscreen();
        fullscreenVideo = video;
        log('info', 'fullscreen: webkitEnterFullscreen requested; ' + describeVideo(video));
        return true;
      }
    } catch (e) {
      log('warn', 'fullscreen: webkitEnterFullscreen threw (' + e + ')');
    }
    return false;
  }

  function defineGetter(target, prop, getter) {
    try {
      Object.defineProperty(target, prop, { configurable: true, get: getter });
      return true;
    } catch (e) { return false; }
  }

  if (!realFullscreenAvailable()) {
    try {
      defineGetter(document, 'fullscreenEnabled', function () { return true; });
      defineGetter(document, 'webkitFullscreenEnabled', function () { return true; });
      defineGetter(document, 'fullscreenElement', function () { return fullscreenVideo; });
      defineGetter(document, 'webkitFullscreenElement', function () { return fullscreenVideo; });
      defineGetter(document, 'webkitCurrentFullScreenElement', function () { return fullscreenVideo; });
      log('debug', 'fullscreen: API restored (iPhone)');
    } catch (e) {}

    var fallbackVideoFor = function (el) {
      if (isVideo(el)) { return el; }
      // A player container: find the video inside it, else the main page video.
      try {
        if (el && el.querySelector) {
          var nested = el.querySelector('video.html5-main-video') || el.querySelector('video');
          if (nested) { return nested; }
        }
      } catch (e) {}
      return mainVideo();
    };

    var requestFullscreen = function () {
      var video = fallbackVideoFor(this);
      if (enterNativeFullscreen(video)) {
        return typeof Promise === 'function' ? Promise.resolve() : undefined;
      }
      var error = new TypeError('Fullscreen is not available for this element');
      return typeof Promise === 'function' ? Promise.reject(error) : undefined;
    };

    try {
      if (window.Element && Element.prototype) {
        var proto = Element.prototype;
        proto.requestFullscreen = requestFullscreen;
        proto.webkitRequestFullscreen = requestFullscreen;
        proto.webkitRequestFullScreen = requestFullscreen;
      }
    } catch (e) { log('warn', 'fullscreen: requestFullscreen patch failed (' + e + ')'); }

    var exitFullscreen = function () {
      var video = fullscreenVideo || mainVideo();
      fullscreenVideo = null;
      try {
        if (video && typeof video.webkitExitFullscreen === 'function') {
          video.webkitExitFullscreen();
        } else if (typeof document.webkitCancelFullScreen === 'function') {
          document.webkitCancelFullScreen();
        }
      } catch (e) {}
      return typeof Promise === 'function' ? Promise.resolve() : undefined;
    };

    try {
      document.exitFullscreen = exitFullscreen;
      document.webkitExitFullscreen = exitFullscreen;
      document.webkitCancelFullScreen = exitFullscreen;
    } catch (e) { log('warn', 'fullscreen: exitFullscreen patch failed (' + e + ')'); }
  }

  // Track native fullscreen state so exitFullscreen()/fullscreenElement behave.
  function onBeginFullscreen(event) {
    var video = event && event.target;
    if (!isVideo(video)) { return; }
    fullscreenVideo = video;
    allowPiP(video);
    log('debug', 'fullscreen: entered native fullscreen; ' + describeVideo(video));
  }

  function onEndFullscreen(event) {
    var video = event && event.target;
    if (isVideo(video) && fullscreenVideo === video) { fullscreenVideo = null; }
    // When the user taps PiP in the native fullscreen player, WebKit ends fullscreen and
    // enters PiP. YouTube's end-fullscreen handler can tear the player down / exit PiP, so
    // swallow this event when the video is already in PiP (Onlyu's PiP was just started or is
    // wanted). A normal fullscreen exit (mode inline) propagates untouched.
    if (isVideo(video) && (isInPiP(video) || pipWanted)) {
      try { event.stopImmediatePropagation(); } catch (e) {}
      log('debug', 'fullscreen: swallowed webkitendfullscreen during PiP switch; ' + describeVideo(video));
    }
  }

  // ===========================================================================
  // 2. PiP guard — keep the PiP window open
  // ===========================================================================

  // True from the moment Onlyu requests PiP (or observes PiP starting) until the video is back
  // inline. While true, YouTube's attempts to programmatically exit PiP are ignored and the
  // PiP-entry events that trigger them are not delivered to YouTube's handlers.
  var pipWanted = false;
  var pipStartedLogged = false;
  var pipVerifyTimer = null;
  var lastSuppressedLog = {};

  function suppressEvent(event) {
    try { event.stopImmediatePropagation(); event.stopPropagation(); } catch (e) {}
  }

  function logSuppressed(reason, video) {
    var now = Date.now();
    // Throttle per reason so each kind of suppression is still visible in diagnostics.
    if (lastSuppressedLog[reason] && now - lastSuppressedLog[reason] < 1500) { return; }
    lastSuppressedLog[reason] = now;
    log('debug', 'PiP guard: suppressed ' + reason + '; ' + describeVideo(video));
  }

  function schedulePiPVerify() {
    if (pipVerifyTimer !== null) { try { clearTimeout(pipVerifyTimer); } catch (e) {} }
    pipVerifyTimer = setTimeout(function () {
      pipVerifyTimer = null;
      if (!pipWanted) { return; }
      var video = mainVideo();
      if (video && !isInPiP(video) && presentationMode(video) && presentationMode(video) !== 'picture-in-picture') {
        // The request was refused (e.g. no user gesture) or the system refused PiP.
        pipWanted = false;
        pipStartedLogged = false;
        updateButtonState();
        log('warn', 'PiP did not start; ' + describeVideo(video));
      }
    }, 1800);
  }

  function markPiPStarted(video, how) {
    pipWanted = true;
    if (!pipStartedLogged) {
      pipStartedLogged = true;
      log('info', 'PiP started (' + how + '); ' + describeVideo(video));
    }
    allowPiP(video);
    updateButtonState();
    schedulePiPVerify();
  }

  function markPiPEnded(video, how) {
    if (!pipWanted && !pipStartedLogged) { return; }
    pipWanted = false;
    pipStartedLogged = false;
    if (pipVerifyTimer !== null) { try { clearTimeout(pipVerifyTimer); } catch (e) {} pipVerifyTimer = null; }
    updateButtonState();
    log('info', 'PiP ended (' + how + '); ' + describeVideo(video));
  }

  // Our capture listeners are registered at document start, before YouTube's player adds its
  // own, so they run first. Entry events are swallowed; exit events propagate so YouTube can
  // restore the inline player.
  window.addEventListener('webkitpresentationmodechanged', function (event) {
    var video = event && event.target;
    if (!isVideo(video)) { return; }
    var mode = presentationMode(video);
    if (mode === 'picture-in-picture' || mode === 'minimized') {
      markPiPStarted(video, 'presentationmodechanged -> ' + mode);
      suppressEvent(event);
      logSuppressed('webkitpresentationmodechanged(' + mode + ')', video);
    } else if (mode === 'inline' || mode === 'fullscreen') {
      // Back inline (user closed PiP / returned from PiP) or moved to fullscreen. Allow
      // YouTube's handler through so the watch page restores.
      if (pipWanted) { markPiPEnded(video, 'presentationmodechanged -> ' + mode); }
    }
  }, true);

  window.addEventListener('enterpictureinpicture', function (event) {
    var video = event && event.target;
    if (!isVideo(video)) { return; }
    markPiPStarted(video, 'enterpictureinpicture');
    suppressEvent(event);
    logSuppressed('enterpictureinpicture', video);
  }, true);

  window.addEventListener('leavepictureinpicture', function (event) {
    var video = event && event.target;
    if (!isVideo(video)) { return; }
    markPiPEnded(video, 'leavepictureinpicture');
    // Let YouTube restore the inline player.
  }, true);

  window.addEventListener('webkitbeginfullscreen', onBeginFullscreen, true);
  window.addEventListener('webkitendfullscreen', onEndFullscreen, true);

  // Refuse YouTube's programmatic exit of PiP while Onlyu's PiP is active.
  if (window.HTMLVideoElement && HTMLVideoElement.prototype) {
    try {
      var videoProto = HTMLVideoElement.prototype;
      var originalSetPM = videoProto.webkitSetPresentationMode;
      if (typeof originalSetPM === 'function' && !videoProto.__onlyuSetPMGuarded) {
        var guardedSetPM = function (mode) {
          if (pipWanted && mode === 'inline' && isInPiP(this)) {
            logSuppressed('webkitSetPresentationMode("inline")', this);
            return undefined;
          }
          var result = originalSetPM.apply(this, arguments);
          if (mode === 'picture-in-picture') {
            // Arm the guard now; the 'PiP started' log comes from the mode-change event so it
            // reflects when the system actually entered PiP.
            pipWanted = true;
            updateButtonState();
            schedulePiPVerify();
          } else if (mode === 'inline' && pipWanted && !isInPiP(this)) {
            // Only reached when not in PiP (a real inline switch) — clear the guard.
            markPiPEnded(this, 'webkitSetPresentationMode("inline")');
          }
          return result;
        };
        try { videoProto.__onlyuSetPMGuarded = true; } catch (e) {}
        try {
          Object.defineProperty(videoProto, 'webkitSetPresentationMode', {
            configurable: true, writable: true, value: guardedSetPM
          });
        } catch (e) {
          videoProto.webkitSetPresentationMode = guardedSetPM;
        }
      }
    } catch (e) {
      log('warn', 'PiP guard: webkitSetPresentationMode patch failed (' + e + ')');
    }
  }

  // Standard exitPictureInPicture API (Safari uses webkitSetPresentationMode; guard both).
  try {
    if (typeof document.exitPictureInPicture === 'function' && !document.__onlyuExitPiPGuarded) {
      var originalExitPiP = document.exitPictureInPicture;
      document.exitPictureInPicture = function () {
        if (pipWanted && isInPiP(mainVideo())) {
          logSuppressed('document.exitPictureInPicture()', mainVideo());
          return typeof Promise === 'function' ? Promise.resolve() : undefined;
        }
        return originalExitPiP.apply(document, arguments);
      };
      try { document.__onlyuExitPiPGuarded = true; } catch (e) {}
    }
  } catch (e) {}

  // ===========================================================================
  // 3. window.__onlyuFs helpers
  // ===========================================================================

  fs.enterFullscreen = function () {
    var video = mainVideo();
    var ok = enterNativeFullscreen(video);
    if (!ok) { log('warn', 'enterFullscreen: no main video / webkitEnterFullscreen unavailable'); }
    return ok;
  };

  fs.enterPiP = function () {
    var video = mainVideo();
    if (!video) {
      log('warn', 'enterPiP: no video element');
      return false;
    }
    allowPiP(video);
    if (isInPiP(video)) {
      pipWanted = true;
      updateButtonState();
      return true;
    }
    pipWanted = true;
    schedulePiPVerify();
    try {
      if (typeof video.webkitSetPresentationMode === 'function') {
        var result = video.webkitSetPresentationMode('picture-in-picture');
        if (result && typeof result.then === 'function') {
          result.then(function () {
            markPiPStarted(video, 'webkitSetPresentationMode promise');
          }, function (error) {
            pipWanted = false;
            updateButtonState();
            log('warn', 'enterPiP: webkitSetPresentationMode rejected (' + ((error && error.name) || error) + ')');
          });
        }
        log('info', 'enterPiP: webkitSetPresentationMode("picture-in-picture") requested; ' + describeVideo(video));
        return true;
      }
      if (typeof video.requestPictureInPicture === 'function') {
        var promise = video.requestPictureInPicture();
        if (promise && typeof promise.then === 'function') {
          promise.then(function () {
            markPiPStarted(video, 'requestPictureInPicture promise');
          }, function (error) {
            pipWanted = false;
            updateButtonState();
            log('warn', 'enterPiP: requestPictureInPicture rejected (' + ((error && error.name) || error) + ')');
          });
        }
        log('info', 'enterPiP: requestPictureInPicture() requested; ' + describeVideo(video));
        return true;
      }
    } catch (e) {
      pipWanted = false;
      updateButtonState();
      log('warn', 'enterPiP: failed (' + e + ')');
      return false;
    }
    pipWanted = false;
    updateButtonState();
    log('warn', 'enterPiP: this WebKit build exposes no PiP API on the video; ' +
      'webkitSetPresentationMode=' + typeof video.webkitSetPresentationMode +
      ' requestPictureInPicture=' + typeof video.requestPictureInPicture);
    return false;
  };

  fs.exitPiP = function () {
    var video = mainVideo();
    if (!video) { return false; }
    // User-initiated exit from our helper: clear the guard first so the call is allowed.
    markPiPEnded(video, 'exitPiP');
    try {
      if (typeof video.webkitSetPresentationMode === 'function') {
        video.webkitSetPresentationMode('inline');
        return true;
      }
      if (typeof document.exitPictureInPicture === 'function') {
        document.exitPictureInPicture();
        return true;
      }
    } catch (e) { log('warn', 'exitPiP failed: ' + e); }
    return false;
  };

  fs.isInPiP = function () { return isInPiP(mainVideo()); };
  fs.isPiPWanted = function () { return pipWanted; };

  // ===========================================================================
  // 4. In-player PiP button, immediately left of the CC button
  // ===========================================================================

  var lastMissingLogAt = 0;

  function ensureStyle() {
    if (document.getElementById && document.getElementById(STYLE_ID)) { return; }
    var parent = document.head || document.documentElement;
    if (!parent || !document.createElement) { return; }
    try {
      var style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = [
        '.onlyu-pip-button {',
        '  display: inline-flex !important; align-items: center !important; justify-content: center !important;',
        '  width: 40px !important; height: 40px !important; min-width: 40px !important; padding: 0 !important;',
        '  margin: 0 3px !important; background: transparent !important; border: 0 !important;',
        '  color: #fff !important; vertical-align: middle !important; position: relative !important;',
        '  flex: 0 0 auto !important; box-sizing: border-box !important; cursor: pointer !important;',
        '  -webkit-tap-highlight-color: transparent !important; z-index: 2 !important;',
        '}',
        '.onlyu-pip-button svg { width: 24px !important; height: 24px !important; display: block !important;',
        '  pointer-events: none !important; }',
        '.onlyu-pip-button.onlyu-pip-overlay {',
        '  position: absolute !important; top: 8px !important; right: 8px !important; left: auto !important;',
        '  z-index: 2147482000 !important; background: rgba(0, 0, 0, 0.45) !important;',
        '  border-radius: 50% !important; margin: 0 !important;',
        '}',
        '.onlyu-pip-button[data-onlyu-pip-active="1"] svg rect.onlyu-pip-frame { stroke: #f00 !important; }',
        '.onlyu-pip-button[data-onlyu-pip-active="1"] svg rect.onlyu-pip-inner { fill: #f00 !important; }',
        // Top-controls layer: while `html.onlyu-controls` is set, the mobile player's top
        // bar is visible, interactive and above the video tap surface, so a press on
        // autoplay / CC / settings / the chevron / the PiP button never reaches the video.
        // YouTube's mobile top bar is `player-top-controls > div.player-controls-top`
        // (left title, right autoplay/CC/gear/PiP row); desktop-style players use
        // `.ytp-chrome-top`. Both are covered.
        // Onlyu's top-controls layer lives inside #movie_player. The player's own top bar
        // (player-top-controls / .ytp-chrome-top) is hidden so YouTube's autohiding bar
        // cannot draw a second copy of the buttons or sit above ours.
        'html.onlyu-controls [data-onlyu-top-controls="1"] {',
        '  position: absolute !important; top: 0 !important; left: 0 !important; right: 0 !important;',
        '  margin: 0 !important; padding: 0 !important;',
        '  pointer-events: none !important;',
        '  z-index: 2147483000 !important;',
        '  display: block !important;',
        '}',
        'html.onlyu-controls [data-onlyu-top-controls="1"][data-onlyu-top-shown="0"] {',
        '  display: none !important;',
        '}',
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind] {',
        '  opacity: 1 !important;',
        '  visibility: visible !important;',
        '  pointer-events: auto !important;',
        '  color: #fff !important;',
        '}',
        'html.onlyu-controls [data-onlyu-top-controls="1"] svg { fill: currentColor !important; }',
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind="autoplay"] {',
        '  width: auto !important; min-width: 40px !important; padding: 0 6px !important;',
        '  display: inline-flex !important; align-items: center !important; justify-content: center !important;',
        '  background: rgba(0, 0, 0, 0.38) !important; border-radius: 18px !important; font-size: 12px !important;',
        '}',
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind="CC"],',
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind="settings"] {',
        '  display: inline-flex !important; align-items: center !important; justify-content: center !important;',
        '  width: 40px !important; height: 40px !important; border-radius: 50% !important;',
        '  background: rgba(0, 0, 0, 0.38) !important;',
        '}',
        'html.onlyu-controls player-top-controls,',
        'html.onlyu-controls .player-top-controls,',
        'html.onlyu-controls .ytp-chrome-top {',
        '  opacity: 0 !important;',
        '  visibility: hidden !important;',
        '  pointer-events: none !important;',
        '}',
        // Onlyu's own in-player buttons keep their 40x40 footprint.
        'html.onlyu-controls .onlyu-miniplayer-chevron,',
        'html.onlyu-controls .onlyu-pip-button {',
        '  display: inline-flex !important; width: 40px !important; min-width: 40px !important;',
        '  height: 40px !important; flex: 0 0 auto !important;',
        '}'
      ].join('\n');
      parent.appendChild(style);
    } catch (e) {}
  }

  function createPipIcon() {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('aria-hidden', 'true');
    var frame = document.createElementNS(ns, 'rect');
    frame.setAttribute('class', 'onlyu-pip-frame');
    frame.setAttribute('x', '2');
    frame.setAttribute('y', '4');
    frame.setAttribute('width', '20');
    frame.setAttribute('height', '16');
    frame.setAttribute('rx', '2');
    frame.setAttribute('ry', '2');
    frame.setAttribute('fill', 'none');
    frame.setAttribute('stroke', '#fff');
    frame.setAttribute('stroke-width', '1.7');
    svg.appendChild(frame);
    var inner = document.createElementNS(ns, 'rect');
    inner.setAttribute('class', 'onlyu-pip-inner');
    inner.setAttribute('x', '11.5');
    inner.setAttribute('y', '12');
    inner.setAttribute('width', '8.5');
    inner.setAttribute('height', '5.5');
    inner.setAttribute('rx', '1');
    inner.setAttribute('ry', '1');
    inner.setAttribute('fill', '#fff');
    svg.appendChild(inner);
    return svg;
  }

  function isVisible(el) {
    if (!el) { return false; }
    try {
      if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) { return false; }
      if (typeof el.getBoundingClientRect === 'function') {
        var rect = el.getBoundingClientRect();
        if (rect && (rect.width <= 0 || rect.height <= 0)) { return false; }
      }
    } catch (e) {}
    return true;
  }

  function describeControl(el) {
    if (!el) { return 'none'; }
    var out = String(el.tagName || '').toLowerCase();
    try {
      var cls = el.getAttribute('class') || el.className || '';
      if (typeof cls === 'string' && cls) { out += '.' + cls.trim().split(/\s+/).join('.'); }
      var aria = el.getAttribute('aria-label');
      if (aria) { out += ' aria="' + aria + '"'; }
      var text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text && text.length <= 12) { out += ' text="' + text + '"'; }
    } catch (e) {}
    return out;
  }

  function normalizedText(el) {
    try { return (el.textContent || '').replace(/\s+/g, ' ').trim(); } catch (e) { return ''; }
  }

  function matchesCC(el) {
    if (!el) { return false; }
    try {
      var cls = '';
      if (el.classList && el.classList.contains('ytp-subtitles-button')) { return true; }
      cls = String((el.getAttribute && el.getAttribute('class')) || el.className || '');
      if (/subtitles?-button|captions?-button|closed-caption/i.test(cls)) { return true; }
      var aria = (el.getAttribute && el.getAttribute('aria-label')) || '';
      if (/subtitles|closed\s*captions?|captions?/i.test(aria)) { return true; }
      var text = normalizedText(el).replace(/\s+/g, '').toUpperCase();
      if (text === 'CC' || text === 'CC✓') { return true; }
    } catch (e) {}
    return false;
  }

  function rectOf(el) {
    try {
      if (el && typeof el.getBoundingClientRect === 'function') { return el.getBoundingClientRect(); }
    } catch (e) {}
    return null;
  }

  /** Walk from the innermost "CC" node up to the control-sized box that holds it. */
  function controlFor(el) {
    var node = el;
    var base = rectOf(el);
    for (var depth = 0; depth < 5 && node; depth++) {
      var tag = String(node.tagName || '').toUpperCase();
      var role = '';
      var cls = '';
      try {
        role = (node.getAttribute && node.getAttribute('role')) || '';
        cls = String((node.getAttribute && node.getAttribute('class')) || node.className || '');
      } catch (e) {}
      if (tag === 'BUTTON' || tag === 'A' || role === 'button' ||
          /BUTTON/.test(tag) || /button/i.test(cls)) {
        return node;
      }
      var parent = node.parentNode;
      if (!parent || parent === document.body || parent === document.documentElement) { break; }
      var pr = rectOf(parent);
      // Stop before a row/cluster that is much larger than the CC node: inserting there would
      // put the PiP button to the left of the autoplay toggle / whole toolbar.
      if (base && pr && (pr.width > base.width + 48 || pr.height > base.height + 24)) { break; }
      node = parent;
    }
    return node || el;
  }

  function findCCButton() {
    // 1. Fast path: well-known class names on visible elements anywhere in the player.
    var classSelectors = [
      '#movie_player .ytp-subtitles-button',
      '.html5-video-player .ytp-subtitles-button',
      '.ytp-subtitles-button',
      '[class*="subtitles-button"]',
      '[class*="captions-button"]'
    ];
    for (var i = 0; i < classSelectors.length; i++) {
      var found;
      try { found = document.querySelectorAll(classSelectors[i]); } catch (e) { found = []; }
      for (var j = 0; j < found.length; j++) {
        if (isVisible(found[j])) { return controlFor(found[j]); }
      }
    }

    // 2. Broad scan: every visible element inside the player (mobile watch page draws CC as
    //    a custom control, not necessarily button[role=button] or .ytp-subtitles-button).
    var player = findPlayerContainer();
    var matches = [];
    var scopes = [];
    if (player) { scopes.push(player); }
    scopes.push(document);
    for (var s = 0; s < scopes.length; s++) {
      var all;
      try { all = scopes[s].querySelectorAll('*'); } catch (e) { all = []; }
      for (var k = 0; k < all.length; k++) {
        var el = all[k];
        if (isOnlyuControl(el)) { continue; }
        if (!isVisible(el)) { continue; }
        if (!matchesCC(el)) { continue; }
        // Ignore a big row whose text only happens to contain CC among other words.
        var text = normalizedText(el);
        if (text.length > 12 && !/subtitles|captions/i.test(String((el.getAttribute && el.getAttribute('aria-label')) || ''))) {
          // still allow if it is a known class-based control
          var cls = String((el.getAttribute && el.getAttribute('class')) || el.className || '');
          if (!/subtitles|caption/i.test(cls)) { continue; }
        }
        matches.push(el);
      }
      if (matches.length) { break; }
    }
    if (!matches.length) { return null; }

    // Keep only innermost matches (drop ancestors of another match), then prefer the one
    // with the shortest text (the CC glyph itself).
    var innermost = matches.filter(function (candidate) {
      for (var m = 0; m < matches.length; m++) {
        if (matches[m] !== candidate && candidate.contains && candidate.contains(matches[m])) { return false; }
      }
      return true;
    });
    innermost.sort(function (a, b) {
      return normalizedText(a).length - normalizedText(b).length;
    });
    return controlFor(innermost[0]);
  }

  function findPlayerContainer() {
    try {
      return document.querySelector('#movie_player') ||
        document.querySelector('.html5-video-player') ||
        document.querySelector('ytm-player') ||
        null;
    } catch (e) { return null; }
  }

  // A press on an in-player button must never reach YouTube's player-level tap handler
  // (which shows the scrub bar / pause / skip overlay). Capture-phase stopPropagation on the
  // button itself; no preventDefault on down so WebKit still synthesises the click.
  function swallowPress(event) {
    try { event.stopPropagation(); } catch (e) {}
  }

  function onPipButtonClick(event) {
    if (event) {
      try { event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); } catch (e) {}
    }
    log('info', 'PiP button tapped');
    var entered = fs.enterPiP();
    log('debug', 'PiP button tapped -> ' + String(entered));
  }

  function updateButtonState() {
    var buttons;
    try { buttons = document.querySelectorAll('[' + PIP_BUTTON_ATTR + '="1"]'); } catch (e) { return; }
    for (var i = 0; i < buttons.length; i++) {
      try {
        var btn = buttons[i];
        if (pipWanted || isInPiP(mainVideo())) {
          btn.setAttribute('data-onlyu-pip-active', '1');
          btn.setAttribute('aria-pressed', 'true');
        } else {
          btn.removeAttribute('data-onlyu-pip-active');
          btn.setAttribute('aria-pressed', 'false');
        }
      } catch (e) {}
    }
  }

  function createPipButton(overlay) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'onlyu-pip-button' + (overlay ? ' onlyu-pip-overlay' : '');
    button.setAttribute(PIP_BUTTON_ATTR, '1');
    button.setAttribute('aria-label', 'Picture in picture');
    button.setAttribute('title', 'Picture in picture');
    button.setAttribute('aria-pressed', 'false');
    try { button.appendChild(createPipIcon()); } catch (e) { button.textContent = 'PiP'; }
    var pressEvents = ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup'];
    for (var i = 0; i < pressEvents.length; i++) {
      try { button.addEventListener(pressEvents[i], swallowPress, true); } catch (e) {}
    }
    button.addEventListener('click', onPipButtonClick, true);
    return button;
  }

  // ---------------------------------------------------------------------------
  // Spacing guard: keep the PiP button clear of the controls to its left
  // ---------------------------------------------------------------------------
  // The mobile watch page positions the autoplay toggle separately from the CC/gear
  // buttons, so a sibling inserted before CC can land on top of it. We never move
  // YouTube's controls in the DOM; instead we measure rects after layout and shift an
  // overlapping left-hand control left with the independent CSS `translate` property.
  var PIP_GAP_PX = 10;
  var pipShiftMemo = typeof WeakMap === 'function' ? new WeakMap() : null;
  var lastBroadScanAt = 0;
  var BROAD_SCAN_THROTTLE_MS = 1000;

  // Onlyu's own injected controls (the miniplayer chevron, the miniplayer card's buttons)
  // must never be moved by the PiP spacing pass or mistaken for YouTube's CC control.
  function isOnlyuControl(el) {
    if (!el) { return false; }
    try {
      if (el.getAttribute && (el.getAttribute('data-onlyu-pip-button') === '1' ||
          el.getAttribute('data-onlyu-miniplayer-chevron') === '1')) { return true; }
      var cls = String((el.getAttribute && el.getAttribute('class')) || el.className || '');
      if (/\bonlyu-pip-button\b|\bonlyu-miniplayer-chevron\b|\bonlyu-miniplayer-controls\b|\bonlyu-miniplayer-tap\b|\bonlyu-mini-pause\b|\bonlyu-mini-close\b/.test(cls)) { return true; }
      if (el.closest && el.closest('[data-onlyu-pip-button="1"], [data-onlyu-miniplayer-chevron="1"], .onlyu-miniplayer-controls')) { return true; }
    } catch (e) {}
    return false;
  }

  function shiftControlLeft(el, dx) {
    if (!el || dx <= 0 || isOnlyuControl(el)) { return false; }
    try {
      var state = pipShiftMemo ? pipShiftMemo.get(el) : null;
      if (!state) {
        state = { x: 0 };
        if (pipShiftMemo) { pipShiftMemo.set(el, state); }
      }
      state.x -= dx;
      if (el.style && typeof el.style.setProperty === 'function') {
        el.style.setProperty('translate', state.x + 'px 0', 'important');
        return true;
      }
    } catch (e) {}
    return false;
  }

  function layoutPipButton(button, forceBroad) {
    if (!button) { return; }
    var br = rectOf(button);
    if (!br || br.width <= 0 || br.height <= 0) { return; } // not laid out yet
    var scope = findPlayerContainer() || document;
    var maxW = Math.max(140, br.width * 3);
    var maxH = Math.max(80, br.height * 2);
    var skipTags = { VIDEO: 1, CANVAS: 1, IFRAME: 1, BODY: 1, HTML: 1, IMG: 1 };

    function collect(all, candidates) {
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if (!el || el === button) { continue; }
        if (isOnlyuControl(el)) { continue; } // never move the chevron or card controls
        if (skipTags[String(el.tagName || '').toUpperCase()]) { continue; }
        if (button.contains && button.contains(el)) { continue; }
        if (el.contains && el.contains(button)) { continue; } // a row/container holding us
        if (!isVisible(el)) { continue; }
        var r = rectOf(el);
        if (!r || r.width <= 0 || r.height <= 0) { continue; }
        if (r.width > maxW || r.height > maxH) { continue; } // video/overlay/whole toolbar
        if (!(r.bottom > br.top && r.top < br.bottom)) { continue; } // different row
        if (r.left >= br.left - 1) { continue; } // not to our left
        if (r.right <= br.left - PIP_GAP_PX + 0.5) { continue; } // already spaced
        candidates.push({ el: el, rect: r });
      }
      return candidates;
    }

    var all;
    try {
      all = scope.querySelectorAll('button, [role="button"], [class*="autonav"], [class*="autoplay"], yt-button-shape, label');
    } catch (e) { all = []; }
    var candidates = collect(all, []);
    if (!candidates.length) {
      // The mobile autoplay toggle can be a custom element (like the CC control), so fall
      // back to a size-bounded scan of every element in the player. Scanning `*` is costly
      // during playback, so throttle it; explicit sweeps and re-insertions retry later.
      var scanNow = Date.now();
      if (forceBroad || scanNow - lastBroadScanAt >= BROAD_SCAN_THROTTLE_MS) {
        lastBroadScanAt = scanNow;
        try { all = scope.querySelectorAll('*'); } catch (e) { all = []; }
        candidates = collect(all, []);
      }
    }
    if (!candidates.length) { return; }
    // Only shift outermost overlapping controls (an inner glyph moves with its button).
    var outer = candidates.filter(function (c) {
      for (var k = 0; k < candidates.length; k++) {
        var o = candidates[k];
        if (o.el !== c.el && o.el.contains && o.el.contains(c.el)) { return false; }
      }
      return true;
    });
    // Closest control first (largest right edge).
    outer.sort(function (a, b) { return b.rect.right - a.rect.right; });
    for (var m = 0; m < outer.length; m++) {
      var c = outer[m];
      // Re-measure: previous shifts in this pass may have changed nothing on c, but keep
      // the math against the button rect which has not moved.
      var overlap = c.rect.right + PIP_GAP_PX - br.left;
      if (overlap <= 0.5) { continue; }
      if (shiftControlLeft(c.el, overlap)) {
        log('debug', 'PiP spacing: shifted control left by ' + Math.round(overlap) + 'px (' +
          describeControl(c.el) + '; left=' + Math.round(c.rect.left) + ' right=' + Math.round(c.rect.right) +
          ', button left=' + Math.round(br.left) + ')');
      }
    }
  }

  function ensurePipButton(forceLayout) {
    var shouldLayout = forceLayout !== false;
    ensureStyle();
    var player = findPlayerContainer();

    // Fast path: if our button is already sitting immediately before a CC-like sibling, keep
    // it there without rescanning the whole player on every mutation. Layout measurement
    // (getBoundingClientRect + candidate scans) is skipped for mutation-driven checks and
    // runs on explicit sweeps / navigation / play events.
    var currentButtons;
    try { currentButtons = document.querySelectorAll('[' + PIP_BUTTON_ATTR + '="1"]'); } catch (e) { currentButtons = []; }
    if (currentButtons.length === 1) {
      var current = currentButtons[0];
      var next = current.nextElementSibling;
      if (current.parentNode && next && next !== current && isVisible(next) && matchesCC(next)) {
        updateButtonState();
        if (shouldLayout) { layoutPipButton(current, true); }
        return;
      }
      // Overlay fallback that has been reparented into the top-controls layer.
      if (current.parentNode && current.parentNode.closest && current.parentNode.closest('[data-onlyu-top-controls="1"]')) {
        updateButtonState();
        return;
      }
    }

    var cc = findCCButton();
    var rightControls = null;
    try {
      rightControls = document.querySelector('#movie_player .ytp-right-controls') ||
        document.querySelector('.html5-video-player .ytp-right-controls') ||
        document.querySelector('.ytp-right-controls');
    } catch (e) {}

    // Target placement: in the CC button's own row, immediately before CC (keeps the autoplay
    // toggle and every other control intact). If the CC button is not in the light DOM yet,
    // append to the player's control bar; if there is no control bar at all, overlay a
    // positioned button inside the player so PiP is still reachable.
    var anchor = (cc && cc.parentNode) ? cc : null;
    var container = anchor ? anchor.parentNode : (rightControls || player);
    var overlay = !anchor && !rightControls && !!player;
    // The PiP button stays in the CC row (or is a top-controls-layer child in the fallback),
    // so the top-controls layer positions it like the YouTube buttons next to it.
    var topLayer = null;
    try { topLayer = findTopLayer ? findTopLayer() : null; } catch (e) {}
    if (topLayer && player && !anchor && !rightControls) {
      container = topLayer;
      overlay = false;
    }
    if (!container) {
      var now = Date.now();
      if (now - lastMissingLogAt > 5000) {
        lastMissingLogAt = now;
        log('debug', 'PiP button: no CC button / control bar / player found yet');
      }
      return;
    }

    var buttons;
    try { buttons = document.querySelectorAll('[' + PIP_BUTTON_ATTR + '="1"]'); } catch (e) { buttons = []; }
    var button = null;
    for (var i = 0; i < buttons.length; i++) {
      var existing = buttons[i];
      if (!button) {
        button = existing;
        continue;
      }
      // Drop duplicates left behind by re-renders.
      if (existing !== button && existing.parentNode) {
        try { existing.parentNode.removeChild(existing); } catch (e) {}
      }
    }

    var isPlaced = !!button && button.parentNode === container && (
      (anchor && button.nextElementSibling === anchor) ||
      (overlay && button.className.indexOf('onlyu-pip-overlay') >= 0) ||
      (!anchor && !overlay)
    );

    if (isPlaced) {
      updateButtonState();
      if (shouldLayout) { layoutPipButton(button, true); }
      return;
    }

    if (!button) {
      try {
        button = createPipButton(overlay);
      } catch (e) {
        log('warn', 'PiP button create failed: ' + e);
        return;
      }
    } else {
      try {
        button.className = 'onlyu-pip-button' + (overlay ? ' onlyu-pip-overlay' : '');
        if (button.parentNode) { button.parentNode.removeChild(button); }
      } catch (e) {}
    }

    try {
      if (anchor) {
        container.insertBefore(button, anchor);
        log('info', 'PiP button added before CC button (' + describeControl(cc) + ')');
      } else if (overlay) {
        container.appendChild(button);
        log('info', 'PiP button added as player overlay (no CC anchor found yet)');
      } else {
        container.appendChild(button);
        log('info', 'PiP button added to control bar end (no CC anchor found yet)');
      }
    } catch (e) {
      log('warn', 'PiP button insert failed: ' + e);
      return;
    }
    updateButtonState();
    layoutPipButton(button, true);
    // Layout may settle a frame later; re-check once after insertion.
    setTimeout(function () {
      try { layoutPipButton(button, false); } catch (e) {}
    }, 250);
  }

  // Re-insert after YouTube re-renders the player / navigates between videos.
  var ensureScheduled = false;
  var ensureLayoutRequested = false;
  function scheduleEnsurePiPButton(layout) {
    if (layout !== false) { ensureLayoutRequested = true; }
    if (ensureScheduled) { return; }
    ensureScheduled = true;
    setTimeout(function () {
      ensureScheduled = false;
      var doLayout = ensureLayoutRequested;
      ensureLayoutRequested = false;
      try { ensurePipButton(doLayout); } catch (e) {}
    }, 200);
  }

  // ---------------------------------------------------------------------------
  // Shared top-controls layer — helpers (see the overlay section below)
  // ---------------------------------------------------------------------------

  function describeNode(el) {
    if (!el) { return 'none'; }
    try {
      var out = '';
      var id = el.id || '';
      var cls = String((el.getAttribute && el.getAttribute('class')) || el.className || '').trim();
      if (id) { out = '#' + id; }
      out += String(el.tagName || '?').toLowerCase();
      if (cls) { out += '.' + cls.split(/\s+/).slice(0, 2).join('.'); }
      return out;
    } catch (e) { return String(el.tagName || '?').toLowerCase(); }
  }

  function isOnlyuNode(el) {
    try {
      if (el && el.closest && el.closest('[' + PIP_BUTTON_ATTR + '="1"], [data-onlyu-miniplayer-chevron="1"], .onlyu-miniplayer-controls')) { return true; }
      var cls = String((el && el.getAttribute && el.getAttribute('class')) || (el && el.className) || '');
      return /\bonlyu-pip-button\b|\bonlyu-miniplayer-chevron\b|\bonlyu-miniplayer-controls\b/.test(cls);
    } catch (e) { return false; }
  }

  function isInPlayer(el) {
    if (!el) { return false; }
    try {
      var player = findPlayerContainer();
      if (!player) { return false; }
      if (el === player) { return true; }
      if (player.contains && player.contains(el)) { return true; }
      if (el.closest && el.closest('#movie_player, .html5-video-player, ytm-player')) { return true; }
      var node = el;
      for (var i = 0; i < 16 && node; i++) {
        if (node === player) { return true; }
        node = node.parentNode || (node.host ? node.host : null);
      }
    } catch (e) {}
    return false;
  }

  // True when the press target is the video surface itself (not a control, not a YouTube
  // overlay chrome element). A tap there keeps YouTube's default: scrub bar / play / skip.
  function isVideoSurface(target) {
    if (!target) { return false; }
    try {
      var t = target;
      if (t.tagName && t.tagName.toUpperCase() === 'VIDEO') { return true; }
      if (t.closest) {
        if (t.closest('button, a, [role="button"], .ytp-chrome-top, .ytp-chrome-bottom, .ytp-chrome-controls, player-top-controls, [class*="player-top-controls"], .player-controls-top, .ytp-overlay, [data-onlyu-pip-button="1"], [data-onlyu-miniplayer-chevron="1"], .onlyu-miniplayer-controls, [data-onlyu-top-controls="1"]')) { return false; }
        return !!t.closest('#movie_player .html5-video-container, #movie_player video, ytm-player video, video.html5-main-video');
      }
    } catch (e) {}
    return false;
  }

  // Classify a top-row control: autoplay toggle, CC, settings gear (or null).
  function classifyTopControl(el) {
    if (!el) { return null; }
    try {
      var cls = String((el.getAttribute && el.getAttribute('class')) || el.className || '');
      var tag = String(el.tagName || '').toUpperCase();
      var aria = String((el.getAttribute && el.getAttribute('aria-label')) || '');
      var text = String(el.textContent || '').replace(/\s+/g, '').toUpperCase();
      if (/autoplay|autonav/i.test(cls) || /autoplay/i.test(aria) || /autoplay/i.test(text)) { return 'autoplay'; }
      if (/pprofile|player-settings|settings-button|settingsicon|gear/i.test(cls) || /settings/i.test(aria) || tag === 'YTM-SETTINGS-BUTTON' || /^GEAR$/.test(text)) { return 'settings'; }
      if (/subtitles?-button|captions?-button|closed-caption|captions?-button|ytmclosedcaptioning/i.test(cls) || /subtitles|closed\s*captions?|captions?/i.test(aria) || text === 'CC' || text === 'CC✓' || tag === 'YT-CLOSED-CAPTIONS-TOGGLE-BUTTON' || tag === 'YTM-CLOSED-CAPTIONING-BUTTON') { return 'CC'; }
    } catch (e) {}
    return null;
  }

  // --- Shared top-controls overlay -----------------------------------------------------
  // The top-row controls (autoplay, CC, settings, PiP, chevron) sit inside a YouTube bar
  // that follows the autohide state and can sit below player overlays. Onlyu pins each of
  // them into one shared overlay layer over the top of the video:
  //   <div data-onlyu-top-controls="1">   position:absolute; top:0; left:0; right:0; height:44px;
  //                                        pointer-events:none; z-index:2147483000
  //   ... the real YouTube buttons (autoplay, CC, settings), the PiP button and, once it
  //       exists, the chevron — each positioned at its measured slot (left/top/width/height),
  //       pointer-events:auto.
  // The YouTube buttons are NOT moved out of their bar: they stay in YouTube's DOM/stacking
  // context and are pinned in place with inline !important left/top/z-index inside the
  // layer's stacking context (z 2147483000), so their click handlers and menu state still
  // work. YouTube's own top bar (player-top-controls / .ytp-chrome-top) is hidden while
  // the layer owns the row.
  // The row is shown by default; a press on the video surface hides it for that touch so
  // YouTube's own scrub bar / play / skip overlay behaves as before (the row comes back on
  // the next press anywhere else in the player).
  // Only the first instance to run (fullscreen.js, before miniplayer.js) installs it.
  var TOP_LAYER_ATTR = 'data-onlyu-top-controls';
  var TOP_LAYER_Z = '2147483000';
  var TOP_ROW_HEIGHT = 44;
  var topCtl = {
    shown: true, placedAt: 0, lastHitKey: '', lastWarnAt: 0, installedAt: 0, lastPressLogAt: 0, lastHitAt: 0
  };
  var ROW_SCAN_MS = 2000;
  var lastRowScanAt = 0;

  function findTopLayer() {
    try { return document.querySelector('[' + TOP_LAYER_ATTR + '="1"]'); } catch (e) { return null; }
  }

  function playerRectOf(player) {
    try { var r = player && player.getBoundingClientRect ? player.getBoundingClientRect() : null; return (r && r.width && r.height) ? r : null; } catch (e) { return null; }
  }

  // Get (or create) the layer inside the player. Its CSS geometry lives in the shared
  // <style> sheet (html.onlyu-controls [data-onlyu-top-controls]).
  function ensureTopLayer(player) {
    var layer = findTopLayer();
    if (layer && player.contains && player.contains(layer)) { return layer; }
    if (layer && layer.parentNode) { try { layer.parentNode.removeChild(layer); } catch (e) {} }
    layer = document.createElement('div');
    layer.setAttribute(TOP_LAYER_ATTR, '1');
    layer.className = 'onlyu-top-controls';
    try { layer.setAttribute('data-onlyu-top-shown', '1'); player.appendChild(layer); } catch (e) { return null; }
    return layer;
  }

  // The YouTube top-row buttons: small visible clickable boxes in the top band of the
  // player, not Onlyu's. Captures each one's home parent and measured slot the first time
  // it is seen (the caller does that before the button is moved).
  function scanYoutubeRow(player) {
    var pr = playerRectOf(player);
    if (!pr) { return []; }
    var layer = findTopLayer();
    var all;
    try { all = player.querySelectorAll('button, [role="button"], yt-closed-captions-toggle-button, ytm-closed-captioning-button, ytm-settings-button'); } catch (e) { all = []; }
    var out = [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!el || isOnlyuNode(el)) { continue; }
      if (el.getAttribute && el.getAttribute('data-onlyu-top-done') === '1') { continue; }
      if (el.closest && el.closest('[' + TOP_LAYER_ATTR + '="1"]')) { continue; }
      if (!isVisible(el)) { continue; }
      var r = el.getBoundingClientRect();
      if (!r || r.width < 16 || r.height < 16 || r.width > 100 || r.height > 64) { continue; }
      if (r.top > pr.top + Math.min(pr.height * 0.4, 90)) { continue; }
      if (r.left < pr.left - 2) { continue; }
      var kind = classifyTopControl(el);
      // Only the row Onlyu knows how to draw (autoplay toggle, CC, settings gear). Other
      // small buttons (titles, share, next, overlays) are left to YouTube.
      if (!kind) { continue; }
      out.push({ el: el, home: el.parentNode, kind: kind, slot: {
        x: Math.round(r.left - pr.left), y: Math.round(r.top - pr.top),
        w: Math.round(r.width), h: Math.round(r.height)
      } });
    }
    return out;
  }

  function ourSlotFor(player, el) {
    // Onlyu's own in-row buttons (PiP, chevron): their slot is relative to the player.
    var pr = playerRectOf(player);
    if (!pr) { return null; }
    var r = el.getBoundingClientRect();
    if (!r || !r.width || !r.height) { return null; }
    return { x: Math.round(r.left - pr.left), y: Math.round(r.top - pr.top), w: Math.round(r.width), h: Math.round(r.height) };
  }

  function rowItems(player, forceScan) {
    var layer = findTopLayer();
    var now = Date.now();
    if (!forceScan && !player.__onlyuTopRowChecked) { forceScan = true; }
    if (forceScan || now - lastRowScanAt >= ROW_SCAN_MS) {
      lastRowScanAt = now;
      player.__onlyuTopRowChecked = now;
      var scanned = scanYoutubeRow(player);
      for (var s = 0; s < scanned.length; s++) {
        var item = scanned[s];
        item.el.__onlyuHomeParent = item.home;
        item.el.__onlyuSlot = item.slot;
        try {
          item.el.setAttribute('data-onlyu-top-slot', '1');
          item.el.setAttribute('data-onlyu-top-kind', item.kind || classifyTopControl(item.el));
          item.el.setAttribute('data-onlyu-top-x', item.slot.x);
          item.el.setAttribute('data-onlyu-top-y', item.slot.y);
          item.el.setAttribute('data-onlyu-top-w', item.slot.w);
          item.el.setAttribute('data-onlyu-top-h', item.slot.h);
        } catch (e) {}
      }
    }
    // Build the current item list: YouTube slots (wherever they live in the player's DOM,
    // marked data-onlyu-top-slot) + Onlyu buttons.
    var out = [];
    try {
      var slots = player.querySelectorAll('[data-onlyu-top-slot="1"]');
      for (var i = 0; i < slots.length; i++) {
        var child = slots[i];
        if (child && child !== layer && !(child.getAttribute && child.getAttribute('data-onlyu-top-done') === '1')) {
          out.push({ el: child, slot: slotFromAttrs(child, player) });
        }
      }
    } catch (e) {}
    try {
      var pip = document.querySelector('[' + PIP_BUTTON_ATTR + '="1"]');
      if (pip) { out.push({ el: pip, slot: ourSlotFor(player, pip), onlyu: true }); }
      var chevron = document.querySelector('[data-onlyu-miniplayer-chevron="1"]');
      if (chevron) { out.push({ el: chevron, slot: ourSlotFor(player, chevron), onlyu: true }); }
    } catch (e) {}
    return out;
  }

  function slotFromAttrs(el, player) {
    var pr = playerRectOf(player);
    var x = parseInt(el.getAttribute('data-onlyu-top-x'), 10);
    var y = parseInt(el.getAttribute('data-onlyu-top-y'), 10);
    var w = parseInt(el.getAttribute('data-onlyu-top-w'), 10);
    var h = parseInt(el.getAttribute('data-onlyu-top-h'), 10);
    if (isNaN(x) || isNaN(y) || isNaN(w) || isNaN(h)) { return null; }
    // YouTube's row may be centered in the player width; scale X by the width ratio so the
    // buttons stay right-aligned after rotation.
    var sx = (el.__onlyuSlot && el.__onlyuSlot.prw && pr) ? pr.width / el.__onlyuSlot.prw : 1;
    if (el.__onlyuSlot && el.__onlyuSlot.prw && pr) {
      x = Math.round(pr.width - (el.__onlyuSlot.prw - el.__onlyuSlot.x - w) - w);
    }
    return { x: x, y: y, w: w, h: h };
  }

  function setRowVisible(show) {
    var layer = findTopLayer();
    if (!layer) { return; }
    try { layer.setAttribute('data-onlyu-top-shown', show ? '1' : '0'); } catch (e) {}
    topCtl.shown = !!show;
  }

  function placeTopControls(forceScan) {
    if (window.__onlyuTopPlacing) { return; }
    var player = findPlayerContainer();
    if (!player) { return; }
    var pr = playerRectOf(player);
    if (!pr) { return; }
    armLayer();
    var layer = ensureTopLayer(player);
    if (!layer) { return; }
    try { window.__onlyuTopPlacing = true; } catch (e) {}
    try {
      var items = rowItems(player, !!forceScan);
      // The YouTube buttons are never moved out of their bar (the bar stays in YouTube's
      // own DOM and stacking context): they are pinned in place over the bar with inline
      // !important left/top and a z-index inside the layer's stacking context. Onlyu's own
      // buttons (PiP, chevron) are children of the layer.
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var el = it.el;
        if (!el || !it.slot) { continue; }
        try {
          if (!it.onlyu) {
            el.style.setProperty('position', 'absolute', 'important');
            el.style.setProperty('left', Math.round(it.slot.x) + 'px', 'important');
            el.style.setProperty('top', Math.round(it.slot.y) + 'px', 'important');
            el.style.setProperty('width', Math.round(it.slot.w) + 'px', 'important');
            el.style.setProperty('height', Math.round(it.slot.h) + 'px', 'important');
            el.style.setProperty('margin', '0', 'important');
            el.style.setProperty('right', 'auto', 'important');
            el.style.setProperty('bottom', 'auto', 'important');
            el.style.setProperty('translate', 'none', 'important');
            el.style.setProperty('transform', 'none', 'important');
            el.style.setProperty('z-index', TOP_LAYER_Z, 'important');
            el.style.setProperty('pointer-events', 'auto', 'important');
          } else {
            if (el.parentNode !== layer) { layer.appendChild(el); }
            el.style.setProperty('position', 'absolute', 'important');
            el.style.setProperty('left', Math.round(it.slot.x) + 'px', 'important');
            el.style.setProperty('top', Math.round(it.slot.y) + 'px', 'important');
            el.style.setProperty('right', 'auto', 'important');
            el.style.setProperty('bottom', 'auto', 'important');
            el.style.setProperty('width', '40px', 'important');
            el.style.setProperty('height', '40px', 'important');
            el.style.setProperty('margin', '0', 'important');
            el.style.setProperty('flex', '0 0 auto', 'important');
            el.style.setProperty('z-index', TOP_LAYER_Z, 'important');
            el.style.setProperty('pointer-events', 'auto', 'important');
          }
        } catch (e) {}
      }
      topCtl.placedAt = Date.now();
      try { hitTestTopRow('placed'); } catch (e) {}
    } catch (e) {
      if (Date.now() - (topCtl.lastWarnAt || 0) > 5000) {
        topCtl.lastWarnAt = Date.now();
        log('warn', 'top controls placement failed: ' + e);
      }
    } finally {
      try { window.__onlyuTopPlacing = false; } catch (e) {}
    }
  }

  // Where a tap at the centre of each top control would land right now; logged once when
  // the row is first shown and whenever it changes, throttled.
  function hitTestTopRow(reason) {
    if (typeof document.elementFromPoint !== 'function') { return; }
    var layer = findTopLayer();
    if (!layer || !layer.children) { return; }
    var nodes = [];
    try {
      var slotted = document.querySelectorAll('[data-onlyu-top-kind]');
      for (var s = 0; s < slotted.length; s++) { nodes.push(slotted[s]); }
    } catch (e) {}
    if (!nodes.length) { for (var c = 0; c < layer.children.length; c++) { nodes.push(layer.children[c]); } }
    var lines = [];
    for (var i = 0; i < nodes.length; i++) {
      var child = nodes[i];
      if (!child || !child.nodeType) { continue; }
      var r = child.getBoundingClientRect ? child.getBoundingClientRect() : null;
      if (!r || !r.width || !r.height) { continue; }
      var cx = Math.round(r.left + r.width / 2);
      var cy = Math.round(r.top + r.height / 2);
      var hit = document.elementFromPoint(cx, cy);
      var self = hit && (hit === child || (child.contains && child.contains(hit)) || (hit.closest && hit.closest('[' + PIP_BUTTON_ATTR + '="1"], [data-onlyu-miniplayer-chevron="1"]')));
      var kind = (child.getAttribute && child.getAttribute('data-onlyu-top-kind')) || (isOnlyuNode(child) ? 'onlyu' : '?');
      var style = window.getComputedStyle ? window.getComputedStyle(child) : null;
      lines.push(kind + ' rect=' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) +
        ' pe=' + (style ? style.pointerEvents : '?') + ' z=' + (style ? style.zIndex : '?') +
        ' hit=' + (self ? 'self' : describeNode(hit)));
    }
    var key = lines.join('|');
    if (!lines.length || key === topCtl.lastHitKey) { return; }
    topCtl.lastHitKey = key;
    log('info', 'hit test (' + reason + '): ' + lines.join(' | '));
  }

  // Put html.onlyu-controls on the document while the watch player exists (the layer's CSS
  // and the press handling hang off it). Removed when the player is gone.
  function armLayer() {
    try {
      var player = findPlayerContainer();
      if (player && document.documentElement && !document.documentElement.classList.contains('html-onlyu-armed')) {
        document.documentElement.classList.add('onlyu-controls');
        document.documentElement.classList.add('html-onlyu-armed');
      }
    } catch (e) {}
  }

  function installTopControls() {
    // Capture the first instance only (fullscreen.js loads before miniplayer.js).
    try { if (window.__onlyuTopControls && window.__onlyuTopControls.__onlyu) { return; } } catch (e) {}
    try {
      window.__onlyuTopControls = { __onlyu: true, version: 1, place: function () { try { placeTopControls(false); } catch (e) {} }, hitTest: function () { try { hitTestTopRow('manual'); } catch (e) {} } };
    } catch (e) {}
    topCtl.installedAt = Date.now();

    // Press handling (capture, before any YouTube handler):
    //   - press on the video surface  → hide the row for this touch: YouTube's own tap
    //     (scrub bar / pause / skip) is untouched, and the row shows again on the next tap;
    //   - press anywhere else in the player (a control, a menu, an overlay) → show the row.
    var pressTypes = ['pointerdown', 'mousedown', 'touchstart'];
    for (var p = 0; p < pressTypes.length; p++) {
      try {
        document.addEventListener(pressTypes[p], function (event) {
          var target = event && (event.target || event.srcElement);
          if (!isInPlayer(target)) { return; }
          if (isVideoSurface(target)) {
            setRowVisible(false);
            return;
          }
          setRowVisible(true);
          if (!event.__onlyuPoked) { try { event.__onlyuPoked = true; } catch (e) {} }
        }, true);
      } catch (e) {}
    }
    // Actual press diagnostics (throttled): the element the finger hit, and whether it is
    // one of the top controls. `press target=<video/overlay>` means the layer is not on top.
    try {
      document.addEventListener('pointerdown', function (event) {
        var now = Date.now();
        if (now - (topCtl.lastPressLogAt || 0) < 1500) { return; }
        var t = event && (event.target || event.srcElement);
        if (!isInPlayer(t)) { return; }
        topCtl.lastPressLogAt = now;
        log('debug', 'press target=' + describeNode(t) + ' video=' + String(isVideoSurface(t)) +
          ' kind=' + String(classifyTopControl(t) || '-') +
          ' xy=' + Math.round(event.clientX || 0) + ',' + Math.round(event.clientY || 0) +
          ' shown=' + String(topCtl.shown));
      }, true);
    } catch (e) {}
    try { document.addEventListener('yt-navigate-finish', function () { armLayer(); placeTopControls(true); }, true); } catch (e) {}
    try { window.addEventListener('resize', function () { placeTopControls(false); }, true); } catch (e) {}
    try { document.addEventListener('play', function () { setTimeout(function () { placeTopControls(false); }, 50); }, true); } catch (e) {}
    try {
      setTimeout(armLayer, 0);
      setTimeout(armLayer, 500);
      setInterval(armLayer, 2000);
    } catch (e) {}
  }

  try { installTopControls(); } catch (e) {}

  try { installTouchLayer(); } catch (e) {}

  var lastObserverAllowAt = 0;
  var lastObserverAllowAt = 0;
  try {
    var observer = new MutationObserver(function () {
      var now = Date.now();
      if (now - lastObserverAllowAt >= 500) {
        lastObserverAllowAt = now;
        allowPiPAll();
      }
      // Placement check only (no rect measurement / broad scans) for DOM churn.
      scheduleEnsurePiPButton(false);
    });
    observer.observe(document.documentElement || document, { childList: true, subtree: true });
  } catch (e) {}

  function sweep() {
    allowPiPAll();
    ensurePipButton(true);
    try {
      if (window.__onlyuTopControls && window.__onlyuTopControls.__onlyu) { placeTopControls(false); }
    } catch (e) {}
    try {
      if (window.__onlyuTopControls && window.__onlyuTopControls.__onlyu && topCtl.placedAt) {
        var now = Date.now();
        if (now - (topCtl.lastHitAt || 0) > 2000) {
          topCtl.lastHitAt = now;
          hitTestTopRow('sweep');
        }
      }
    } catch (e) {}
  }

  try { document.addEventListener('DOMContentLoaded', sweep); } catch (e) {}
  try { window.addEventListener('load', sweep); } catch (e) {}
  try {
    document.addEventListener('yt-navigate-finish', sweep);
    document.addEventListener('yt-page-data-updated', sweep);
    document.addEventListener('play', function () { allowPiPAll(); scheduleEnsurePiPButton(true); }, true);
    document.addEventListener('loadedmetadata', function () { allowPiPAll(); scheduleEnsurePiPButton(true); }, true);
  } catch (e) {}

  setInterval(sweep, 2000);
  if (document.readyState === 'loading') {
    try { document.addEventListener('readystatechange', sweep); } catch (e) {}
  } else {
    sweep();
  }

  post({ type: 'scriptInstalled', script: 'fullscreen', version: VERSION });
})();
