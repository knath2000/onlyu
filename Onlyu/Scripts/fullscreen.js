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
// v0.2.6 (app v0.9.4): top-controls PORTAL inside YouTube's player overlay. Build 26 logs
//         showed the v0.2.5 layer (inside #movie_player) hit-tested to
//         `div.player-controls-background` for every control — that div is YouTube's full-
//         width touch surface in `#player-control-overlay`, painted above #movie_player's
//         stacking context — and the CC/autoplay/settings scan over #movie_player found
//         nothing because on the mobile watch page those controls live inside the overlay.
//         fullscreen.js now creates one portal as the LAST child of `.player-controls-content`
//         (fallback `#player-control-overlay`; position:absolute; inset:0; pointer-events:none;
//         z-index:2147483647), discovers autoplay/CC/settings by scanning the overlay /
//         player container, MOVES the real YouTube buttons into the portal (their handlers
//         and menu state stay attached) and adds Onlyu's PiP + chevron as portal children,
//         each positioned over the top of the video. A press on a portal control is stopped
//         at capture so it never reaches the overlay's touch surface; a press on the video
//         surface still hides the row for that touch and leaves YouTube's scrub bar / play /
//         skip handling untouched. Re-homes on re-renders. Logs the portal's parent and the
//         overlay subtree when no control is found, plus `hit test: <kind> … hit=self` and
//         `press target=… kind=…`. Native fullscreen (webkitEnterFullscreen) is unchanged.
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
// v0.2.7: one auto-hide controller owns both YouTube's playback controls (pause / play / skip /
//         scrub) and the top-controls portal (chevron, autoplay, CC, settings, PiP). While the
//         video is playing both are hidden by default; a tap anywhere on the video shows both
//         and hides them together after ~1.2 s. Paused / ended keeps both visible. Pressing a
//         control or opening a menu suspends the timer until the interaction ends.
// v0.3.5: YouTube could be left believing it was fullscreen (it never heard the end of native
//         fullscreen) and drew its fullscreen panel over the title and comments. That state is
//         now reset when the video is really inline, and the panel is hidden by CSS.
// v0.3.9: while the native player is active, a fullscreen request (YouTube's pull-down on the
//         title) opens that player's full screen; iOS's would show the paused web video.
// v0.3.8: the row has a fifth button, "native player" (native-player.js), after the chevron.
// v0.3.6: the top row is not placed again while nothing changed (same portal, children, inline
//         styles and player size, all buttons present, no element added or removed), and the
//         hit test runs only after a pass that moved something.
(function () {
  'use strict';

  var VERSION = '0.3.9';

  // Rests while this web view is covered (page-idle.js).
  function every(fn, ms) {
    var page = window.__onlyuPage;
    if (page && typeof page.every === 'function') { page.every(fn, ms); } else { setInterval(fn, ms); }
  }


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

  /** Keep PiP disabled by default so iOS never auto-enters PiP on swipe-up to home. */
  function disallowPiP(video) {
    if (!isVideo(video)) { return; }
    try { video.disablePictureInPicture = true; } catch (e) {}
    try {
      if (video.setAttribute) { video.setAttribute('disablePictureInPicture', ''); }
    } catch (e) {}
  }

  function allowPiPAll() {
    var videos;
    try { videos = document.querySelectorAll('video'); } catch (e) { videos = []; }
    for (var i = 0; i < videos.length; i++) {
      // The system player only shows its PiP button when the video allows PiP.
      if (pipWanted || fromFullscreen(videos[i])) { allowPiP(videos[i]); }
      else { disallowPiP(videos[i]); }
    }
  }

  // ===========================================================================
  // 1. Fullscreen API restoration (iPhone has no element Fullscreen API)
  // ===========================================================================

  var fullscreenVideo = null;
  // Entering PiP ends fullscreen, in either order, so the exit is remembered briefly.
  var FULLSCREEN_GRACE_MS = 1000;
  var lastFullscreenVideo = null;
  var lastFullscreenEndAt = 0;
  // Native fullscreen takes a moment to open; until then the video still reads as inline.
  var FULLSCREEN_OPENING_MS = 1500;
  var lastFullscreenStartAt = 0;
  var RECONCILE_DELAY_MS = 300;

  function fromFullscreen(video) {
    return !!video && (fullscreenVideo === video || video.webkitDisplayingFullscreen === true ||
      presentationMode(video) === 'fullscreen' ||
      (lastFullscreenVideo === video && Date.now() - lastFullscreenEndAt < FULLSCREEN_GRACE_MS));
  }

  function realFullscreenAvailable() {
    try {
      return !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
    } catch (e) { return false; }
  }

  // True when the native player (native-player.js) is showing and takes the request. The web
  // video is left alone, and YouTube's own fullscreen state is put back.
  function nativePlayerTakesFullscreen() {
    try {
      var native = window.__onlyuNativePlayer;
      if (!native || typeof native.fullscreen !== 'function' || native.fullscreen() !== true) { return false; }
    } catch (e) { return false; }
    log('info', 'fullscreen: handed to the native player');
    scheduleReconcile('native-player');
    return true;
  }

  function enterNativeFullscreen(video) {
    if (!video) { return false; }
    if (nativePlayerTakesFullscreen()) { return true; }
    allowPiP(video);
    try {
      if (typeof video.webkitEnterFullscreen === 'function') {
        video.webkitEnterFullscreen();
        fullscreenVideo = video;
        lastFullscreenStartAt = Date.now();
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
    lastFullscreenStartAt = Date.now();
    allowPiP(video);
    log('debug', 'fullscreen: entered native fullscreen; ' + describeVideo(video));
  }

  function onEndFullscreen(event) {
    var video = event && event.target;
    if (isVideo(video) && fullscreenVideo === video) {
      fullscreenVideo = null;
      lastFullscreenVideo = video;
      lastFullscreenEndAt = Date.now();
      setTimeout(allowPiPAll, FULLSCREEN_GRACE_MS + 100);
    }
    // When the user taps PiP in the native fullscreen player, WebKit ends fullscreen and
    // enters PiP. YouTube's end-fullscreen handler can tear the player down / exit PiP, so
    // swallow this event when the video is already in PiP (Onlyu's PiP was just started or is
    // wanted). A normal fullscreen exit (mode inline) propagates untouched.
    if (isVideo(video) && (isInPiP(video) || pipWanted)) {
      try { event.stopImmediatePropagation(); } catch (e) {}
      log('debug', 'fullscreen: swallowed webkitendfullscreen during PiP switch; ' + describeVideo(video));
    }
    scheduleReconcile('fullscreen-ended');
  }

  // YouTube leaves its fullscreen state only when it hears the video's end event, which is
  // swallowed above on a PiP switch and which WebKit does not always send. While it stays set,
  // YouTube draws its fullscreen panel below the player, over the title and comments.
  function reconcileFullscreenState(reason) {
    if (!onWatchPage() || pipWanted || pipDeciding || pipDropping) { return; }
    if (Date.now() - lastFullscreenStartAt < FULLSCREEN_OPENING_MS) { return; }
    try {
      var player = document.querySelector('#movie_player');
      if (!player || typeof player.isFullscreen !== 'function' ||
          typeof player.setFauxFullscreen !== 'function') { return; }
      if (player.isFullscreen() !== true) { return; }
      var video = mainVideo();
      if (!video || isInPiP(video)) { return; }
      var mode = presentationMode(video);
      if (mode ? mode !== 'inline' : video.webkitDisplayingFullscreen !== false) { return; }
      // Cleared first: YouTube can pause the video if document.fullscreenElement is still set.
      fullscreenVideo = null;
      player.setFauxFullscreen(false);
      log('info', 'fullscreen: YouTube still thought it was fullscreen; reset (' + reason + ')');
    } catch (e) {
      log('warn', 'fullscreen state reset failed (' + e + ')');
    }
  }

  function scheduleReconcile(reason) {
    setTimeout(function () { reconcileFullscreenState(reason); }, RECONCILE_DELAY_MS);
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
    disallowPiP(video);
    updateButtonState();
    log('info', 'PiP ended (' + how + '); ' + describeVideo(video));
    scheduleReconcile('pip-ended');
  }

  // PiP started from the fullscreen player is either its PiP button, or iOS moving the video
  // into PiP because the app is being left. Only the first is kept. The page can't tell them
  // apart at once: background.js hears from native that the app is leaving.
  var PIP_DECIDE_MS = 300;
  var PIP_DROP_SETTLE_MS = 1500;
  var pipDeciding = false;
  var pipDropping = false;

  function appLeaving() {
    try {
      var bg = window.__onlyuBg;
      return !!(bg && typeof bg.isLeaving === 'function' && bg.isLeaving());
    } catch (e) { return false; }
  }

  function startFullscreenPiP(video, how) {
    pipDeciding = true;
    markPiPStarted(video, how);
    setTimeout(function () {
      pipDeciding = false;
      if (!pipWanted || !isInPiP(video)) { return; }
      if (!appLeaving()) {
        log('info', 'PiP from fullscreen kept; ' + describeVideo(video));
        return;
      }
      log('info', 'PiP from fullscreen while leaving the app -> audio only; ' + describeVideo(video));
      pipDropping = true;
      markPiPEnded(video, 'app leaving');
      exitToInline(video);
      setTimeout(function () { pipDropping = false; }, PIP_DROP_SETTLE_MS);
    }, PIP_DECIDE_MS);
  }

  function exitToInline(video) {
    try {
      if (typeof originalSetPM === 'function') { originalSetPM.call(video, 'inline'); }
      else if (typeof video.webkitSetPresentationMode === 'function') { video.webkitSetPresentationMode('inline'); }
    } catch (e) { log('warn', 'PiP exit failed: ' + e); }
  }

  // Our capture listeners are registered at document start, before YouTube's player adds its
  // own, so they run first. Entry events are swallowed; exit events propagate so YouTube can
  // restore the inline player.
  var originalSetPM = null;
  window.addEventListener('webkitpresentationmodechanged', function (event) {
    var video = event && event.target;
    if (!isVideo(video)) { return; }
    var mode = presentationMode(video);
    if (mode === 'picture-in-picture' || mode === 'minimized') {
      if (!pipWanted && !pipDropping && fromFullscreen(video)) {
        startFullscreenPiP(video, 'fullscreen -> ' + mode);
      } else if (!pipWanted) {
        log('warn', 'PiP guard: unsolicited ' + mode + ' (user did not tap PiP); exiting');
        disallowPiP(video);
        exitToInline(video);
        return;
      } else {
        markPiPStarted(video, 'presentationmodechanged -> ' + mode);
      }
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
    if (!pipWanted && !pipDropping && fromFullscreen(video)) {
      startFullscreenPiP(video, 'fullscreen -> enterpictureinpicture');
    } else if (!pipWanted) {
      log('warn', 'PiP guard: unsolicited enterpictureinpicture (user did not tap PiP); ignoring');
      disallowPiP(video);
      return;
    } else {
      markPiPStarted(video, 'enterpictureinpicture');
    }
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
    // YouTube may call the video's own method instead of the Fullscreen API.
    ['webkitEnterFullscreen', 'webkitEnterFullScreen'].forEach(function (name) {
      try {
        var proto = HTMLVideoElement.prototype;
        var original = proto[name];
        if (typeof original !== 'function') { return; }
        Object.defineProperty(proto, name, {
          configurable: true, writable: true,
          value: function () {
            if (nativePlayerTakesFullscreen()) { return undefined; }
            return original.apply(this, arguments);
          }
        });
      } catch (e) {
        log('warn', 'fullscreen: ' + name + ' patch failed (' + e + ')');
      }
    });
    try {
      var videoProto = HTMLVideoElement.prototype;
      originalSetPM = videoProto.webkitSetPresentationMode;
      if (typeof originalSetPM === 'function' && !videoProto.__onlyuSetPMGuarded) {
        var guardedSetPM = function (mode) {
          if (pipWanted && mode === 'inline' && isInPiP(this)) {
            logSuppressed('webkitSetPresentationMode("inline")', this);
            return undefined;
          }
          if (mode === 'fullscreen' && nativePlayerTakesFullscreen()) { return undefined; }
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
  // True while a PiP that started from fullscreen is being judged or closed. Pauses seen then
  // are not the user's, and native must not treat PiP as active.
  fs.isDroppingPiP = function () { return pipDeciding || pipDropping; };

  // ===========================================================================
  // 4. In-player PiP button, immediately left of the CC button
  // ===========================================================================

  var lastMissingLogAt = 0;

  // YouTube keeps an empty player on browsing pages, so Onlyu's controls are limited to video
  // pages (same pattern as miniplayer.js).
  var WATCH_RE = /^\/(watch|shorts)\b/;
  var WATCH_PAGE_ATTR = 'data-onlyu-watch-page';

  function onWatchPage() {
    try { return WATCH_RE.test(location.pathname); } catch (e) { return false; }
  }

  // Marks <html> with the page type and, off a video page, removes the PiP button. The
  // top-controls layer is hidden by CSS rather than removed: it can hold YouTube's buttons.
  function syncWatchPage() {
    var watch = onWatchPage();
    try {
      var root = document.documentElement;
      var value = watch ? '1' : '0';
      if (root && root.getAttribute(WATCH_PAGE_ATTR) !== value) { root.setAttribute(WATCH_PAGE_ATTR, value); }
      if (!watch) {
        var buttons = document.querySelectorAll('[' + PIP_BUTTON_ATTR + '="1"]');
        for (var i = 0; i < buttons.length; i++) {
          if (buttons[i].parentNode) { buttons[i].parentNode.removeChild(buttons[i]); }
        }
      }
    } catch (e) {}
    return watch;
  }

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
        // Top-controls portal: one empty layer that is the LAST child of
        // `.player-controls-content` (fallback: `#player-control-overlay`). Because it is a
        // later sibling in YouTube's own overlay stacking context, it paints ABOVE
        // `.player-controls-background` (YouTube's full-width player-tap surface) and gets
        // the hit. `inset: 0` + `pointer-events: none` so the rest of the video is still
        // YouTube's; the slotted children re-enable pointer events. Positions are relative
        // to the portal (== the overlay box), set inline per control.
        'html.onlyu-controls [data-onlyu-top-controls="1"] {',
        '  position: absolute !important; top: 0 !important; left: 0 !important; right: 0 !important; bottom: 0 !important;',
        '  margin: 0 !important; padding: 0 !important; border: 0 !important;',
        '  pointer-events: none !important;',
        '  z-index: 2147483647 !important;',
        '  display: block !important;',
        '  overflow: visible !important;',
        '  background: transparent !important;',
        '}',
        'html.onlyu-controls [data-onlyu-top-controls="1"][data-onlyu-top-shown="0"] {',
        '  display: none !important;',
        '}',
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind] {',
        '  opacity: 1 !important;',
        '  visibility: visible !important;',
        '  pointer-events: auto !important;',
        '  color: #fff !important;',
        '  box-sizing: border-box !important;',
        '}',
        'html.onlyu-controls [data-onlyu-top-controls="1"] svg { fill: currentColor !important; }',
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind="autoplay"] {',
        '  width: auto !important; min-width: 40px !important; height: 40px !important; padding: 0 8px !important;',
        '  display: inline-flex !important; align-items: center !important; justify-content: center !important;',
        '  background: rgba(0, 0, 0, 0.38) !important; border-radius: 20px !important; font-size: 12px !important;',
        '}',
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind="CC"],',
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind="settings"],',
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind="PiP"],',
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind="chevron"],',
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind="native"] {',
        '  display: inline-flex !important; align-items: center !important; justify-content: center !important;',
        '  width: 40px !important; height: 40px !important; border-radius: 50% !important;',
        '  background: rgba(0, 0, 0, 0.38) !important;',
        '}',
        // The overlay content node can fade / disable itself with the player autohide state.
        // Onlyu's playback-controls state owns that visibility now: shown keeps the content
        // (YouTube pause / play / skip / scrub + the top portal) visible; hidden fades the
        // whole content layer and disables every descendant control so the video surface
        // underneath receives the next tap. YouTube's own autohide cannot hide one group
        // independently of the other.
        'html.onlyu-controls .player-controls-content:has(> [data-onlyu-top-controls="1"]) {',
        '  opacity: 1 !important;',
        '  visibility: visible !important;',
        '}',
        'html.onlyu-controls[data-onlyu-playback-controls="hidden"] .player-controls-content:has(> [data-onlyu-top-controls="1"]) {',
        '  opacity: 0 !important;',
        '  visibility: hidden !important;',
        '  pointer-events: none !important;',
        '}',
        'html.onlyu-controls[data-onlyu-playback-controls="hidden"] .player-controls-content:has(> [data-onlyu-top-controls="1"]) * {',
        '  pointer-events: none !important;',
        '}',
        'html.onlyu-controls player-top-controls,',
        'html.onlyu-controls .player-top-controls,',
        'html.onlyu-controls .ytp-chrome-top,',
        // YouTube's own top bar in the overlay: the buttons have been moved into the portal,
        // so the bar itself (title / gradient / tap surface) is hidden while the portal owns
        // the row.
        'html.onlyu-controls .player-controls-top,',
        'html.onlyu-controls .player-controls-top-right,',
        'html.onlyu-controls .ytwPlayerTopControlsHost {',
        '  opacity: 0 !important;',
        '  visibility: hidden !important;',
        '  pointer-events: none !important;',
        '}',
        // The portal's own children must stay visible even though they came from the hidden bar.
        'html.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind] {',
        '  opacity: 1 !important;',
        '  visibility: visible !important;',
        '}',
        // Onlyu's own in-player buttons keep their 40x40 footprint.
        'html.onlyu-controls .onlyu-miniplayer-chevron,',
        'html.onlyu-controls .onlyu-pip-button {',
        '  display: inline-flex !important; width: 40px !important; min-width: 40px !important;',
        '  height: 40px !important; flex: 0 0 auto !important;',
        '}',
        // YouTube's fullscreen panel (like / share row, related strip). Onlyu's fullscreen is
        // always the iOS player, so it only ever shows up over the inline page.
        'html.onlyu-controls player-fullscreen-controls { display: none !important; }',
        // Off a video page the whole layer is hidden (see syncWatchPage). Keep this last.
        'html[data-onlyu-watch-page="0"] [data-onlyu-top-controls="1"] { display: none !important; }'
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
          el.getAttribute('data-onlyu-miniplayer-chevron') === '1' || el.getAttribute('data-onlyu-native-button') === '1')) { return true; }
      var cls = String((el.getAttribute && el.getAttribute('class')) || el.className || '');
      if (/\bonlyu-pip-button\b|\bonlyu-miniplayer-chevron\b|\bonlyu-native-button\b|\bonlyu-miniplayer-controls\b|\bonlyu-mini-pause\b|\bonlyu-mini-close\b/.test(cls)) { return true; }
      if (el.closest && el.closest('[data-onlyu-pip-button="1"], [data-onlyu-miniplayer-chevron="1"], [data-onlyu-native-button="1"], .onlyu-miniplayer-controls, [data-onlyu-top-controls="1"]')) { return true; }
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
        // Controls in the top-controls portal are positioned by the portal itself.
        if (el.closest && el.closest('[data-onlyu-top-controls="1"]')) { continue; }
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
    if (!syncWatchPage()) { return; }
    if (appLeaving()) { return; }
    var shouldLayout = forceLayout !== false;
    ensureStyle();
    var player = findPlayerContainer();

    // Top-controls portal path (v0.2.6): when the watch-page overlay exists, the PiP button
    // lives in the portal with the real autoplay / CC / settings buttons and the chevron —
    // over the top of the video, above YouTube's `.player-controls-background` touch surface.
    // The portal positions it; there is no CC-anchor insertion or spacing pass to run here.
    var portalLayerEarly = null;
    try { portalLayerEarly = typeof findTopLayer === 'function' ? findTopLayer() : null; } catch (e) {}
    var overlayHostEarly = null;
    try { overlayHostEarly = typeof findOverlayHost === 'function' ? findOverlayHost() : null; } catch (e) {}
    if (player && overlayHostEarly && overlayHostEarly.el) {
      if (!portalLayerEarly) { try { portalLayerEarly = ensureTopLayer(); } catch (e) {} }
      if (portalLayerEarly) {
        var pitPip = null;
        var pitButtons;
        try { pitButtons = document.querySelectorAll('[' + PIP_BUTTON_ATTR + '="1"]'); } catch (e) { pitButtons = []; }
        for (var pitIndex = 0; pitIndex < pitButtons.length; pitIndex++) {
          if (!pitPip) { pitPip = pitButtons[pitIndex]; }
          else if (pitButtons[pitIndex].parentNode) { try { pitButtons[pitIndex].parentNode.removeChild(pitButtons[pitIndex]); } catch (e) {} }
        }
        if (!pitPip) {
          try {
            pitPip = createPipButton(false);
            pitPip.className = 'onlyu-pip-button';
            portalLayerEarly.appendChild(pitPip);
            log('info', 'PiP button added to the top-controls portal');
          } catch (e) { log('warn', 'PiP button create failed: ' + e); return; }
        } else if (pitPip.parentNode !== portalLayerEarly) {
          try { portalLayerEarly.appendChild(pitPip); pitPip.className = 'onlyu-pip-button'; } catch (e) {}
        }
        updateButtonState();
        return;
      }
    }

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
      // The PiP button lives in the top-controls portal: the portal positions it over the
      // top of the video, so there is nothing to re-insert or measure here.
      if (current.parentNode && current.parentNode.getAttribute && current.parentNode.getAttribute('data-onlyu-top-controls') === '1') {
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
      // Anything inside the top-controls portal is managed by Onlyu (our own buttons and the
      // moved YouTube buttons) — never re-discovered by scans or touched by other passes.
      if (el && el.closest && el.closest('[' + PIP_BUTTON_ATTR + '="1"], [data-onlyu-miniplayer-chevron="1"], [data-onlyu-native-button="1"], .onlyu-miniplayer-controls, [data-onlyu-top-controls="1"]')) { return true; }
      var cls = String((el && el.getAttribute && el.getAttribute('class')) || (el && el.className) || '');
      return /\bonlyu-pip-button\b|\bonlyu-miniplayer-chevron\b|\bonlyu-native-button\b|\bonlyu-miniplayer-controls\b/.test(cls);
    } catch (e) { return false; }
  }

  function isInPlayer(el) {
    if (!el) { return false; }
    try {
      var player = findPlayerContainer();
      if (!player) { return false; }
      if (el === player) { return true; }
      if (player.contains && player.contains(el)) { return true; }
      // The mobile watch page's overlay (#player-control-overlay > .player-controls-content)
      // can hang off #player-container-id next to #movie_player rather than inside it.
      var container = document.getElementById('player-container-id');
      if (container && container.contains && container.contains(el)) { return true; }
      if (el.closest && el.closest('#movie_player, .html5-video-player, ytm-player, #player-control-overlay, #player-container-id')) { return true; }
      var node = el;
      for (var i = 0; i < 16 && node; i++) {
        if (node === player) { return true; }
        node = node.parentNode || (node.host ? node.host : null);
      }
    } catch (e) {}
    return false;
  }

  // True when the press target is the video surface itself (not a button, scrubber or menu).
  // Empty space and plain wrappers inside YouTube's overlay count as video surface.
  function isVideoSurface(target) {
    if (!target) { return false; }
    try {
      var t = target;
      if (t.tagName && t.tagName.toUpperCase() === 'VIDEO') { return true; }
      if (t.closest) {
        if (t.closest('button, a, [role="button"], .ytp-chrome-top, .ytp-chrome-bottom, .ytp-chrome-controls, player-top-controls, [class*="player-top-controls"], .player-controls-top, .ytp-overlay, [data-onlyu-pip-button="1"], [data-onlyu-miniplayer-chevron="1"], [data-onlyu-native-button="1"], .onlyu-miniplayer-controls, [data-onlyu-top-controls="1"]')) { return false; }
        if (t.closest('yt-progress-bar, [role="slider"], input, label') || t.closest(AUTOHIDE_MENU_SELECTOR)) { return false; }
        // YouTube's own full-width player-tap surface inside the overlay is "video", not "control".
        if (t.closest('.player-controls-background, .player-controls-background-container')) { return true; }
        return !!t.closest('#movie_player .html5-video-container, #movie_player video, ytm-player video, video.html5-main-video, #player-control-overlay');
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

  // --- Top-controls portal (embedded player only) --------------------------------------
  // Build 26 logs: the v0.2.5 layer lived inside #movie_player, a lower stacking context than
  // YouTube's `#player-control-overlay`, where `div.player-controls-background` is the full-
  // width touch surface (it has YouTube's touch handlers). elementFromPoint at the chevron /
  // PiP returned `div.player-controls-background.contrast-audit-fixes`, so a tap there was a
  // player tap (scrub bar / pause / skip). And on the mobile watch page autoplay / CC /
  // settings are rendered inside the overlay, not #movie_player, so the old scan found none.
  // Fix: one portal, the LAST child of `.player-controls-content` (fallback:
  // `#player-control-overlay`), painted after (above) the background in the same stacking
  // context. The real YouTube buttons are MOVED into the portal (handlers/menus stay
  // attached, `data-onlyu-top-kind=autoplay|CC|settings`), and Onlyu's PiP + chevron are
  // portal children. Every control sits over the top strip of the video; a press on one is
  // stopped at capture on the control and never reaches the background. A press on the
  // video surface hides the row for that touch so YouTube's own scrub bar / play / skip
  // behaves as before. Only the first instance to run (fullscreen.js) installs it.
  var TOP_LAYER_ATTR = 'data-onlyu-top-controls';
  var TOP_PORTAL_Z = '2147483647';
  var TOP_ROW_HEIGHT = 44;
  var TOP_ROW_PAD_X = 12;
  var TOP_ROW_Y = 8;
  var TOP_ROW_BTN_SIZE = 40;
  var TOP_ROW_GAP = 8;
  var topCtl = {
    shown: true, placedAt: 0, lastHitKey: '', lastWarnAt: 0, installedAt: 0, lastPressLogAt: 0, lastHitAt: 0,
    portalReason: '', portalParent: null, lastScanLogAt: 0, subtreeLoggedAt: 0, lastMoveLogAt: 0,
    retryTimer: null, retryCount: 0
  };
  var ROW_SCAN_MS = 2000;
  var ROW_RETRY_MS = 200;
  var ROW_RETRY_MAX = 10;
  var lastRowScanAt = 0;

  // --- Playback-controls auto-hide -----------------------------------------------------
  // One state owns both groups:
  //   YouTube playback chrome (pause / play / skip / scrub) — hidden by fading the overlay
  //     content layer that hosts the portal;
  //   the top-controls portal (chevron / autoplay / CC / settings / PiP) — hidden by its own
  //     data-onlyu-top-shown attribute.
  // Playing videos hide both by default. A tap on the video toggles both; showing them
  // re-arms a short timer. Pausing brings both up, and they stay until tapped. Pressing any control, dragging the
  // scrubber or leaving a menu open blocks the hide until the interaction ends.
  var PLAYBACK_CONTROLS_ATTR = 'data-onlyu-playback-controls';
  var AUTOHIDE_DELAY_MS = 1200;
  var AUTOHIDE_RETRY_MS = 250;
  var AUTOHIDE_TAP_SLOP = 12;
  var AUTOHIDE_TAP_MAX_MS = 800;
  // iOS sends delayed mouse and click events after a tap's pointer/touch events.
  var AUTOHIDE_EMULATED_MOUSE_MS = 700;
  var AUTOHIDE_MENU_SELECTOR = '.ytp-popup, .ytp-settings-menu, .ytSpecBottomSheetLayoutContentWrapper, ytm-menu-popup-renderer, tp-yt-paper-dialog, tp-yt-paper-menu, [role="menu"], ytm-menu, ytm-sheet, .player-controls-menu';
  var playbackCtl = {
    hidden: false, timer: null, pressing: false, press: null, lastTouchReleaseAt: 0, lastLogAt: 0, lastLogMessage: ''
  };

  function isMiniplayerActive() {
    try { return document.documentElement.classList.contains('onlyu-miniplayer'); } catch (e) { return false; }
  }

  function videoIsPlaying() {
    var video = mainVideo();
    return !!(video && !video.paused && !video.ended);
  }

  function hasOpenPlaybackMenu() {
    try {
      var menus = document.querySelectorAll(AUTOHIDE_MENU_SELECTOR);
      for (var i = 0; i < menus.length; i++) {
        if (isVisible(menus[i])) { return true; }
      }
    } catch (e) {}
    return false;
  }

  function logPlaybackControls(message) {
    var now = Date.now();
    if (message === playbackCtl.lastLogMessage && now - (playbackCtl.lastLogAt || 0) < 1000) { return; }
    playbackCtl.lastLogAt = now;
    playbackCtl.lastLogMessage = message;
    log('debug', message);
  }

  function cancelPlaybackHide() {
    if (playbackCtl.timer !== null) {
      try { clearTimeout(playbackCtl.timer); } catch (e) {}
      playbackCtl.timer = null;
    }
  }

  function applyPlaybackControlsHidden(hidden, reason) {
    var next = !!hidden;
    var changed = playbackCtl.hidden !== next;
    playbackCtl.hidden = next;
    try {
      if (document.documentElement) {
        document.documentElement.setAttribute(PLAYBACK_CONTROLS_ATTR, next ? 'hidden' : 'shown');
      }
    } catch (e) {}
    var layer = findTopLayer();
    if (layer) {
      try { layer.setAttribute('data-onlyu-top-shown', next ? '0' : '1'); } catch (e) {}
    }
    topCtl.shown = !next;
    if (changed) {
      var word = next ? (reason === 'video-tap' ? 'hidden' : 'auto-hidden') : 'shown';
      logPlaybackControls('playback controls ' + word + ' (' + (reason || 'state') + ')');
    }
  }

  function portalMissingTopControls(layer) {
    if (!layer || !layer.querySelector) { return true; }
    try {
      return !layer.querySelector('[data-onlyu-top-kind="autoplay"]') ||
        !layer.querySelector('[data-onlyu-top-kind="CC"]') ||
        !layer.querySelector('[data-onlyu-top-kind="settings"]');
    } catch (e) { return true; }
  }

  function scheduleTopControlsRetry() {
    if (topCtl.retryTimer !== null || topCtl.retryCount >= ROW_RETRY_MAX) { return; }
    topCtl.retryCount += 1;
    topCtl.retryTimer = setTimeout(function () {
      topCtl.retryTimer = null;
      try { placeTopControls(true); } catch (e) {}
    }, ROW_RETRY_MS);
  }

  function showPlaybackControls(reason) {
    var videoTap = reason === 'video-tap' || reason === 'video-click';
    if (videoTap) { reconcileFullscreenState(reason); }
    cancelPlaybackHide();
    applyPlaybackControlsHidden(false, reason);
    if (videoTap) {
      try {
        var layer = findTopLayer();
        if (portalMissingTopControls(layer)) {
          // YouTube may only create the buttons in response to this tap.
          topCtl.retryCount = 0;
          placeTopControls(true);
        }
      } catch (e) {}
    }
  }

  function playbackHideTick(reason) {
    playbackCtl.timer = null;
    if (!videoIsPlaying() || isMiniplayerActive()) { return; }
    if (playbackCtl.pressing || hasOpenPlaybackMenu()) {
      playbackCtl.timer = setTimeout(function () {
        playbackCtl.timer = null;
        playbackHideTick(reason);
      }, AUTOHIDE_RETRY_MS);
      return;
    }
    applyPlaybackControlsHidden(true, reason || 'auto');
  }

  function armPlaybackHide(reason) {
    cancelPlaybackHide();
    if (playbackCtl.hidden || !videoIsPlaying() || isMiniplayerActive()) { return; }
    playbackCtl.timer = setTimeout(function () {
      playbackCtl.timer = null;
      playbackHideTick(reason);
    }, AUTOHIDE_DELAY_MS);
  }

  function refreshPlaybackControls(reason) {
    if (videoIsPlaying()) {
      if (!playbackCtl.hidden) { armPlaybackHide(reason); }
    } else {
      showPlaybackControls(reason);
    }
  }

  function findTopLayer() {
    try { return document.querySelector('[' + TOP_LAYER_ATTR + '="1"]'); } catch (e) { return null; }
  }

  function playerRectOf(player) {
    try { var r = player && player.getBoundingClientRect ? player.getBoundingClientRect() : null; return (r && r.width && r.height) ? r : null; } catch (e) { return null; }
  }

  // The element the portal goes into: `.player-controls-content` (YouTube's overlay content,
  // the sibling stacking context of `.player-controls-background`), else the overlay itself.
  function findOverlayHost() {
    try {
      var content = document.querySelector('.player-controls-content');
      if (content) { return { el: content, reason: 'player-controls-content' }; }
      var overlay = document.querySelector('#player-control-overlay');
      if (overlay) { return { el: overlay, reason: 'player-control-overlay' }; }
      var container = document.getElementById('player-container-id');
      if (container) { return { el: container, reason: 'player-container-id' }; }
    } catch (e) {}
    return null;
  }

  // Get (or create) the portal as the LAST child of the overlay host. If YouTube re-renders
  // the content (new node), the old portal is dropped and a new one is appended.
  function ensureTopLayer() {
    var host = findOverlayHost();
    if (!host || !host.el) { return null; }
    var layer = findTopLayer();
    if (layer && layer.parentNode === host.el && !host.el.__onlyuPortalReset) {
      if (layer !== host.el.lastElementChild) { try { host.el.appendChild(layer); } catch (e) {} }
      topCtl.portalReason = host.reason;
      topCtl.portalParent = host.el;
      return layer;
    }
    if (layer && layer.parentNode) { try { layer.parentNode.removeChild(layer); } catch (e) {} }
    layer = document.createElement('div');
    layer.setAttribute(TOP_LAYER_ATTR, '1');
    layer.className = 'onlyu-top-controls';
    layer.setAttribute('data-onlyu-top-shown', playbackCtl.hidden ? '0' : '1');
    try { host.el.appendChild(layer); } catch (e) { return null; }
    topCtl.portalReason = host.reason;
    topCtl.portalParent = host.el;
    // A new home usually means YouTube just created its overlay: scan it now, with fresh
    // retries in case its buttons render later.
    topCtl.scanned = false;
    topCtl.retryCount = 0;
    var now = Date.now();
    if (now - (topCtl.lastSubtreeAt || 0) > 5000) {
      topCtl.lastSubtreeAt = now;
      log('info', 'portal inside ' + host.reason + ': ' + describeSubtree(host.el));
    }
    return layer;
  }

  // Compact diagnostic listing of the overlay's direct children (tag.cls rect), logged when
  // no top-row control is found so the Diagnostics sheet shows where YouTube put them.
  function describeSubtree(el) {
    try {
      var parts = [];
      var kids = el.children || [];
      for (var i = 0; i < kids.length && i < 14; i++) {
        var c = kids[i];
        var r = c.getBoundingClientRect ? c.getBoundingClientRect() : null;
        parts.push(describeNode(c) + (r && r.width ? ' ' + Math.round(r.width) + 'x' + Math.round(r.height) + '@' + Math.round(r.left) + ',' + Math.round(r.top) : ''));
        var g = c.children || [];
        for (var j = 0; j < g.length && j < 6; j++) {
          var gc = g[j];
          var gr = gc.getBoundingClientRect ? gc.getBoundingClientRect() : null;
          parts.push('  ' + describeNode(gc) + (gr && gr.width ? ' ' + Math.round(gr.width) + 'x' + Math.round(gr.height) : ''));
        }
      }
      return parts.join(' ; ').slice(0, 700);
    } catch (e) { return '?'; }
  }

  // Stop a press on a control from reaching YouTube's overlay touch surface: capture-phase
  // stopPropagation on the control itself. No preventDefault on down (click must synthesise).
  function swallowControlPress(event) {
    try { event.stopPropagation(); } catch (e) {}
  }

  // YouTube's top-row buttons inside the overlay / player container: small visible boxes in
  // the top band, classified by aria-label / class / custom tag as autoplay, CC or settings.
  function scanYoutubeRow() {
    var host = findOverlayHost();
    var player = findPlayerContainer();
    var pr = playerRectOf(player) || (host && playerRectOf(host.el));
    if (!pr) { return []; }
    var scopes = [];
    if (host && host.el) { scopes.push(host.el); }
    var overlay = document.querySelector('#player-control-overlay');
    if (overlay && overlay !== (host && host.el)) { scopes.push(overlay); }
    var container = document.getElementById('player-container-id');
    if (container) { scopes.push(container); }
    if (player) { scopes.push(player); }
    var out = [];
    var seen = [];
    for (var s = 0; s < scopes.length; s++) {
      var all;
      try { all = scopes[s].querySelectorAll('button, [role="button"], yt-closed-captions-toggle-button, ytm-closed-captioning-button, ytm-settings-button, yt-button-shape, label, [class*="autoplay"], [class*="autonav"], [class*="player-settings"], [class*="closed-caption"], [class*="captions"]'); } catch (e) { all = []; }
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if (!el || el.__onlyuSeen) { continue; }
        el.__onlyuSeen = true;
        seen.push(el); // always cleared at the end of this scope, so the flag never sticks
        // Anything already in the portal (Onlyu's buttons + the moved YouTube buttons) is
        // placed from its stored slot, never re-scanned (the move changed its home rect).
        if (el.closest && el.closest('[' + TOP_LAYER_ATTR + '="1"]')) { continue; }
        if (isOnlyuNode(el)) { continue; }
        if (!isVisible(el)) { continue; }
        var r = el.getBoundingClientRect();
        if (!r || r.width < 16 || r.height < 16 || r.width > 160 || r.height > 64) { continue; }
        if (r.top > pr.top + Math.min(pr.height * 0.45, 100)) { continue; }
        if (r.left < pr.left - 4) { continue; }
        var kind = classifyTopControl(el);
        if (!kind) { continue; }
        // Avoid classifying an inner glyph of an element already found (keep outermost box).
        var dup = false;
        for (var k = 0; k < out.length; k++) {
          if (out[k].el === el) { dup = true; break; }
        }
        if (dup) { continue; }
        out.push({ el: el, kind: kind, slot: {
          x: Math.round(r.left - pr.left), y: Math.round(r.top - pr.top),
          w: Math.round(r.width), h: Math.round(r.height)
        } });
      }
      for (var z = 0; z < seen.length; z++) { try { delete seen[z].__onlyuSeen; } catch (e) {} }
    }
    // Drop inner children of a found element (e.g. an svg/span also classified).
    out = out.filter(function (it) {
      for (var m = 0; m < out.length; m++) {
        if (out[m].el !== it.el && out[m].el.contains && out[m].el.contains(it.el)) { return false; }
      }
      return true;
    });
    return out;
  }

  function parseSlot(el) {
    var x = parseInt(el.getAttribute('data-onlyu-top-x'), 10);
    var y = parseInt(el.getAttribute('data-onlyu-top-y'), 10);
    var w = parseInt(el.getAttribute('data-onlyu-top-w'), 10);
    var h = parseInt(el.getAttribute('data-onlyu-top-h'), 10);
    if (isNaN(x) || isNaN(y) || isNaN(w) || isNaN(h)) { return null; }
    return { x: x, y: y, w: w, h: h };
  }

  function rememberSlot(el, kind, slot) {
    try {
      el.__onlyuHomeParent = el.__onlyuHomeParent || el.parentNode;
      el.__onlyuSlot = slot;
      el.setAttribute('data-onlyu-top-kind', kind);
      el.setAttribute('data-onlyu-top-x', slot.x);
      el.setAttribute('data-onlyu-top-y', slot.y);
      el.setAttribute('data-onlyu-top-w', slot.w);
      el.setAttribute('data-onlyu-top-h', slot.h);
    } catch (e) {}
  }

  // Install (once per node) capture-phase press swallowers on a YouTube button moved into the
  // portal: the press must never reach YouTube's overlay touch surface
  // (div.player-controls-background), whose handlers treat it as a tap on the video and bring
  // up the scrub bar / pause / skip overlay. No preventDefault on down: the click must still
  // be synthesised so the button's own handler runs.
  function isolatePortalControl(el) {
    if (!el || el.__onlyuIsolated) { return; }
    el.__onlyuIsolated = true;
    var pressEvents = ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup'];
    for (var i = 0; i < pressEvents.length; i++) {
      try { el.addEventListener(pressEvents[i], swallowControlPress, true); } catch (e) {}
    }
  }

  // Put a control in the portal and position it over the top strip of the video.
  function placePortalChild(el, slot, kind, isOnlyu) {
    if (!el || !slot) { return; }
    var layer = findTopLayer();
    if (!layer) { return; }
    if (el.parentNode !== layer) {
      try { layer.appendChild(el); } catch (e) {}
    }
    // Tag every portal child by kind (autoplay | CC | settings | PiP | chevron | native): the CSS
    // shows/re-enables interaction only for [data-onlyu-top-kind] children, and the hit test
    // lists each control by its kind.
    if (!isOnlyu) { isolatePortalControl(el); }
    rememberSlot(el, kind, slot);
    var w = (isOnlyu || kind === 'CC' || kind === 'settings') ? TOP_ROW_BTN_SIZE : Math.max(TOP_ROW_BTN_SIZE, Math.round(slot.w));
    var h = TOP_ROW_BTN_SIZE;
    try {
      el.style.setProperty('position', 'absolute', 'important');
      el.style.setProperty('left', Math.round(slot.x) + 'px', 'important');
      el.style.setProperty('top', Math.round(slot.y) + 'px', 'important');
      el.style.setProperty('width', w + 'px', 'important');
      el.style.setProperty('height', h + 'px', 'important');
      el.style.setProperty('margin', '0', 'important');
      el.style.setProperty('right', 'auto', 'important');
      el.style.setProperty('bottom', 'auto', 'important');
      el.style.setProperty('translate', 'none', 'important');
      el.style.setProperty('transform', 'none', 'important');
      el.style.setProperty('z-index', '2', 'important');
      el.style.setProperty('pointer-events', 'auto', 'important');
      el.style.setProperty('opacity', '1', 'important');
      el.style.setProperty('visibility', 'visible', 'important');
    } catch (e) {}
  }

  function pipOf(layer) {
    try { return layer.querySelector('[' + PIP_BUTTON_ATTR + '="1"]'); } catch (e) { return null; }
  }

  function placeOnlyuSlots(layer, pr) {
    if (!layer || !pr) { return; }
    // The top row over the video, left to right:
    //   chevron (40px) · native (40px) · autoplay · CC · settings · PiP (40px)
    // Chevron at the left edge with the native player button after it, PiP at the right edge, the YouTube controls distributed in
    // between from their measured slots without overlapping each other or the corners.
    var pip = layer.querySelector('[' + PIP_BUTTON_ATTR + '="1"]');
    var chevron = layer.querySelector('[data-onlyu-miniplayer-chevron="1"]');
    if (!chevron) {
      try {
        for (var c = 0; c < layer.children.length; c++) {
          if (layer.children[c].getAttribute && layer.children[c].getAttribute('data-onlyu-miniplayer-chevron') === '1') { chevron = layer.children[c]; break; }
        }
      } catch (eC) {}
    }
    var left = TOP_ROW_PAD_X;
    var right = pr.width - TOP_ROW_PAD_X;
    var chevronX = left;
    var chevronY = TOP_ROW_Y;
    var pipX = right - TOP_ROW_BTN_SIZE;
    var pipY = TOP_ROW_Y;
    if (chevron) {
      var chevronSlot = { x: chevronX, y: chevronY, w: TOP_ROW_BTN_SIZE, h: TOP_ROW_BTN_SIZE };
      placePortalChild(chevron, chevronSlot, 'chevron', true);
      chevron.__onlyuSlot = chevronSlot;
      left = chevronX + TOP_ROW_BTN_SIZE + TOP_ROW_GAP;
    }
    var native = layer.querySelector('[data-onlyu-native-button="1"]');
    if (native) {
      placePortalChild(native, { x: left, y: TOP_ROW_Y, w: TOP_ROW_BTN_SIZE, h: TOP_ROW_BTN_SIZE }, 'native', true);
      left += TOP_ROW_BTN_SIZE + TOP_ROW_GAP;
    }
    if (pip) {
      var pipSlot = { x: pipX, y: pipY, w: TOP_ROW_BTN_SIZE, h: TOP_ROW_BTN_SIZE };
      placePortalChild(pip, pipSlot, 'PiP', true);
      pip.__onlyuSlot = pipSlot;
      right = pipX - TOP_ROW_GAP;
    }
    // YouTube controls: uniform row y & height, right-aligned between chevron and PiP with
    // equal spacing so every button sits on one horizontal axis.
    var row = [];
    try {
      for (var k = 0; k < layer.children.length; k++) {
        var kd = layer.children[k];
        if (!kd || kd === pip || kd === chevron || kd === native) { continue; }
        if (!(kd.getAttribute && kd.getAttribute('data-onlyu-top-kind'))) { continue; }
        var kind = kd.getAttribute('data-onlyu-top-kind');
        if (kind === 'PiP' || kind === 'chevron' || kind === 'native') { continue; }
        var sx = parseInt(kd.getAttribute('data-onlyu-top-x'), 10);
        var sy = parseInt(kd.getAttribute('data-onlyu-top-y'), 10);
        var sw = parseInt(kd.getAttribute('data-onlyu-top-w'), 10);
        var sh = parseInt(kd.getAttribute('data-onlyu-top-h'), 10);
        if (isNaN(sx) || isNaN(sy) || isNaN(sw) || isNaN(sh)) { continue; }
        var normW = (kind === 'CC' || kind === 'settings') ? TOP_ROW_BTN_SIZE : Math.max(TOP_ROW_BTN_SIZE, sw);
        row.push({ el: kd, x: sx, y: TOP_ROW_Y, w: normW, h: TOP_ROW_BTN_SIZE });
      }
    } catch (eRow) {}
    row.sort(function (a, b) { return a.x - b.x; });
    var gap = TOP_ROW_GAP;
    var total = 0;
    for (var t = 0; t < row.length; t++) { total += row[t].w; if (t) { total += gap; } }
    var xPos = [];
    if (left + total <= right) {
      var cursor = Math.max(left, Math.round(right - total));
      for (var r = 0; r < row.length; r++) { xPos[r] = cursor; cursor += row[r].w + gap; }
    } else {
      var cur = left;
      for (var q = 0; q < row.length; q++) {
        var want = Math.max(cur, Math.min(row[q].x, right - row[q].w));
        xPos[q] = want;
        cur = want + row[q].w + 2;
      }
    }
    for (var i2 = 0; i2 < row.length; i2++) {
      var it2 = row[i2];
      placePortalChild(it2.el, { x: xPos[i2], y: TOP_ROW_Y, w: it2.w, h: TOP_ROW_BTN_SIZE }, it2.el.getAttribute('data-onlyu-top-kind'), false);
    }
  }

  function setRowVisible(show) {
    if (show) { showPlaybackControls('row'); return; }
    cancelPlaybackHide();
    applyPlaybackControlsHidden(true, 'row');
  }

  function ensurePortalStyles() {
    // The CSS sheet (html.onlyu-controls [data-onlyu-top-controls] …) is in ensureStyle().
    try { ensureStyle(); } catch (e) {}
  }

  // What the last pass left behind: the portal, the player size and each control with its
  // inline style. No layout is read beyond the player box the caller already has.
  function topRowState(layer, pr) {
    var nodes = [];
    var styles = [];
    var children = (layer && layer.children) || [];
    for (var i = 0; i < children.length; i++) {
      nodes.push(children[i]);
      styles.push(children[i].getAttribute ? children[i].getAttribute('style') : null);
    }
    return { layer: layer, parent: layer && layer.parentNode, width: pr.width, height: pr.height, nodes: nodes, styles: styles };
  }

  function sameTopRow(a, b) {
    if (!a || !b || a.layer !== b.layer || a.parent !== b.parent || a.width !== b.width ||
        a.height !== b.height || a.nodes.length !== b.nodes.length) { return false; }
    for (var i = 0; i < a.nodes.length; i++) {
      if (a.nodes[i] !== b.nodes[i] || a.styles[i] !== b.styles[i]) { return false; }
    }
    return true;
  }

  function topRowUnchanged(pr) {
    if (topCtl.dirty || !topCtl.rowState) { return false; }
    var layer = findTopLayer();
    if (!layer || portalMissingTopControls(layer)) { return false; }
    var host = findOverlayHost();
    if (!host || host.el !== layer.parentNode) { return false; }
    return sameTopRow(topCtl.rowState, topRowState(layer, pr));
  }

  // Text updates (the time display) cannot add, remove or re-render a control.
  function changesElements(records) {
    if (!records || !records.length) { return true; }
    for (var i = 0; i < records.length; i++) {
      var lists = [records[i].addedNodes, records[i].removedNodes];
      for (var l = 0; l < lists.length; l++) {
        for (var n = 0; lists[l] && n < lists[l].length; n++) {
          if (lists[l][n] && lists[l][n].nodeType === 1) { return true; }
        }
      }
    }
    return false;
  }

  function placeTopControls(forceScan, fullPass) {
    if (!syncWatchPage()) { return; }
    if (appLeaving()) { return; }
    if (window.__onlyuTopPlacing) { return; }
    var player = findPlayerContainer();
    if (!player) { return; }
    var pr = playerRectOf(player);
    if (!pr) { return; }
    if (!forceScan && !fullPass && topRowUnchanged(pr)) { return; }
    armLayer();
    ensurePortalStyles();
    try { window.__onlyuTopPlacing = true; } catch (e) {}
    try {
      var layer = ensureTopLayer();
      if (!layer) { return; }
      var before = topCtl.rowState;
      var now = Date.now();
      var scan = !!forceScan || !topCtl.scanned || (now - lastRowScanAt >= ROW_SCAN_MS);
      // A pass too soon to rescan leaves the page marked as changed, so a re-rendered button
      // is still picked up by the next one.
      if (scan) { topCtl.dirty = false; }
      var found = [];
      if (scan) {
        lastRowScanAt = now;
        topCtl.scanned = true;
        found = scanYoutubeRow();
        if (found.length) {
          for (var f = 0; f < found.length; f++) {
            var it = found[f];
            rememberSlot(it.el, it.kind, it.slot);
          }
          if (!topCtl.scanFoundLogged || topCtl.scanFoundKey !== found.map(function (x) { return x.kind + ':' + x.slot.x + ',' + x.slot.y + ' ' + x.slot.w + 'x' + x.slot.h; }).join('|')) {
            topCtl.scanFoundLogged = true;
            topCtl.scanFoundKey = found.map(function (x) { return x.kind + ':' + x.slot.x + ',' + x.slot.y + ' ' + x.slot.w + 'x' + x.slot.h; }).join('|');
            log('info', 'portal scanned top controls: ' + found.map(function (x) { return x.kind + '@' + x.slot.x + ',' + x.slot.y + ' ' + x.slot.w + 'x' + x.slot.h; }).join(' | '));
          }
        } else if (now - (topCtl.lastScanLogAt || 0) > 5000) {
          topCtl.lastScanLogAt = now;
          var hostNow = findOverlayHost();
          log('info', 'portal scan found no autoplay/CC/settings; overlay subtree: ' + describeSubtree(hostNow && hostNow.el ? hostNow.el : player));
        }
      }
      // Adopt any Onlyu-owned button (chevron from miniplayer.js, PiP) that landed as a child
      // of the overlay host instead of the portal (e.g. a script appended it before the portal
      // existed): move it into the portal so it paints above the touch surface too.
      try {
        var hostEl = findOverlayHost();
        if (hostEl && hostEl.el) {
          var strayChevron = hostEl.el.querySelector('[data-onlyu-miniplayer-chevron="1"]');
          if (strayChevron && strayChevron.parentNode !== layer) { layer.appendChild(strayChevron); }
          var strayNative = hostEl.el.querySelector('[data-onlyu-native-button="1"]');
          if (strayNative && strayNative.parentNode !== layer) { layer.appendChild(strayNative); }
          var strayPip = hostEl.el.querySelector('[' + PIP_BUTTON_ATTR + '="1"]');
          if (strayPip && strayPip.parentNode !== layer) { layer.appendChild(strayPip); }
        }
      } catch (eAdopt) {}
      // Place every control that was found (moved into the portal, handlers stay attached).
      var placed = [];
      for (var i = 0; i < found.length; i++) {
        var it2 = found[i];
        placePortalChild(it2.el, it2.slot, it2.kind, false);
        placed.push(it2);
      }
      // Controls already in the portal that the scan did not re-report (e.g. re-rendered
      // hidden bar with the same node): re-place from their stored slot.
      try {
        var existing = layer.querySelectorAll('[data-onlyu-top-kind]');
        for (var e = 0; e < existing.length; e++) {
          var el = existing[e];
          if (isOnlyuNode(el)) { continue; }
          var slot = parseSlot(el);
          if (!slot) { continue; }
          placePortalChild(el, slot, el.getAttribute('data-onlyu-top-kind'), false);
        }
      } catch (e2) {}
      placeOnlyuSlots(layer, pr);
      // Buttons that arrive late get the full display time, not what is left of the tap's.
      if (found.length && playbackCtl.timer !== null && !playbackCtl.hidden) { armPlaybackHide('controls-arrived'); }
      if (portalMissingTopControls(layer)) {
        scheduleTopControlsRetry();
      } else {
        topCtl.retryCount = 0;
        if (topCtl.retryTimer !== null) { try { clearTimeout(topCtl.retryTimer); } catch (eRt) {} topCtl.retryTimer = null; }
      }
      topCtl.placedAt = Date.now();
      topCtl.rowState = topRowState(layer, pr);
      // The hit test forces layout, so it only follows a pass that moved something.
      if (found.length || !sameTopRow(before, topCtl.rowState)) {
        try { hitTestTopRow(forceScan ? 'placed' : 'sweep'); } catch (e3) {}
      }
    } catch (e) {
      topCtl.rowState = null;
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
    for (var c = 0; c < layer.children.length; c++) {
      var ch = layer.children[c];
      if (ch && ch.nodeType && ch.getAttribute && ch.getAttribute('data-onlyu-top-kind')) { nodes.push(ch); }
    }
    if (!nodes.length) {
      try { for (var c2 = 0; c2 < layer.children.length; c2++) { nodes.push(layer.children[c2]); } } catch (e) {}
    }
    var lines = [];
    for (var i = 0; i < nodes.length; i++) {
      var child = nodes[i];
      if (!child || !child.nodeType) { continue; }
      var r = child.getBoundingClientRect ? child.getBoundingClientRect() : null;
      if (!r || !r.width || !r.height) { continue; }
      var cx = Math.round(r.left + r.width / 2);
      var cy = Math.round(r.top + r.height / 2);
      var hit = document.elementFromPoint(cx, cy);
      var self = hit && (hit === child || (child.contains && child.contains(hit)) || (hit.closest && hit.closest('[' + PIP_BUTTON_ATTR + '="1"], [data-onlyu-miniplayer-chevron="1"], [data-onlyu-native-button="1"]')));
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

  // Put html.onlyu-controls on the document while the watch player exists (the portal's CSS
  // and the press handling hang off it).
  function armLayer() {
    try {
      var root = document.documentElement;
      var player = findPlayerContainer();
      if (player && root) {
        if (!root.classList.contains('html-onlyu-armed')) {
          root.classList.add('onlyu-controls');
          root.classList.add('html-onlyu-armed');
        }
        if (!root.hasAttribute(PLAYBACK_CONTROLS_ATTR)) {
          root.setAttribute(PLAYBACK_CONTROLS_ATTR, playbackCtl.hidden ? 'hidden' : 'shown');
        }
      }
    } catch (e) {}
  }

  function pressPoint(event) {
    try {
      var touch = event && event.touches && event.touches[0];
      if (touch) { return { x: touch.clientX, y: touch.clientY }; }
      if (event && typeof event.clientX === 'number' && typeof event.clientY === 'number') {
        return { x: event.clientX, y: event.clientY };
      }
    } catch (e) {}
    return null;
  }

  function followsTouchRelease() {
    return Date.now() - playbackCtl.lastTouchReleaseAt < AUTOHIDE_EMULATED_MOUSE_MS;
  }

  function onPlaybackPress(event) {
    // One press per tap: touch and mouse events repeat the pointerdown.
    var type = (event && event.type) || '';
    if (type !== 'pointerdown' && playbackCtl.pressing) { return; }
    if (type === 'mousedown' && followsTouchRelease()) { return; }
    var target = event && (event.target || event.srcElement);
    if (!isInPlayer(target)) { return; }
    topCtl.dirty = true;
    playbackCtl.pressing = true;
    var videoTap = isVideoSurface(target);
    var point = pressPoint(event);
    playbackCtl.press = {
      videoTap: videoTap, wasHidden: playbackCtl.hidden, moved: false, at: Date.now(), x: point ? point.x : 0, y: point ? point.y : 0
    };
    // A control press shows the group immediately (control handlers still receive the press:
    // nothing is prevented here) and holds the timer. A video/background press waits for
    // release so a scroll/swipe that starts on the video never flashes the controls: only a
    // short tap with little movement brings them up.
    if (videoTap) { cancelPlaybackHide(); return; }
    showPlaybackControls('control-press');
  }

  function onPlaybackMove(event) {
    var press = playbackCtl.press;
    if (!press || !press.videoTap || press.moved) { return; }
    var point = pressPoint(event);
    if (point && (Math.abs(point.x - press.x) > AUTOHIDE_TAP_SLOP || Math.abs(point.y - press.y) > AUTOHIDE_TAP_SLOP)) {
      press.moved = true;
    }
  }

  function onPlaybackRelease(event) {
    var type = (event && event.type) || '';
    if (/^(pointer|touch)/.test(type)) { playbackCtl.lastTouchReleaseAt = Date.now(); }
    var press = playbackCtl.press;
    if (!playbackCtl.pressing) { return; }
    playbackCtl.press = null;
    playbackCtl.pressing = false;
    var cancelled = /cancel$/.test(type);
    if (press && press.videoTap && !press.moved && !cancelled && Date.now() - press.at <= AUTOHIDE_TAP_MAX_MS) {
      if (press.wasHidden || isMiniplayerActive()) {
        showPlaybackControls('video-tap');
        armPlaybackHide('video-tap');
      } else {
        cancelPlaybackHide();
        applyPlaybackControlsHidden(true, 'video-tap');
      }
      return;
    }
    armPlaybackHide('interaction-ended');
  }

  function onPlaybackClick(event) {
    var target = event && (event.target || event.srcElement);
    if (!isInPlayer(target)) { return; }
    // Keyboard / synthetic clicks do not always produce a pointerdown. A click on the video
    // shows both groups; a click on a control keeps them up and re-arms the timer. The click
    // that follows a tap is skipped, so it cannot undo the tap's hide.
    if (isVideoSurface(target) && !followsTouchRelease()) { showPlaybackControls('video-click'); }
    armPlaybackHide('click');
  }

  function onPlaybackPlay() {
    if (!isMiniplayerActive()) { armPlaybackHide('playing'); }
    setTimeout(function () { placeTopControls(portalMissingTopControls(findTopLayer())); }, 50);
  }

  function onPlaybackPause() {
    showPlaybackControls('paused');
  }

  // Opening a player settings sheet can make WebKit pause the media element.
  // Remember a playing session only for a settings interaction on this video.
  var settingsPlayback = null;
  var SETTINGS_GEAR_SELECTOR = '[data-onlyu-top-kind="settings"], .ytp-settings-button, [class*="settings-button"], ytm-settings-button, [aria-label="Settings"], .player-settings-icon, [aria-label="Playback Settings"]';
  // Ignores the hash: YouTube appends #bottom-sheet while the sheet is open.
  function settingsPageKey() {
    try { return String(location.origin || '') + String(location.pathname || '') + String(location.search || ''); } catch (e) { return ''; }
  }
  fs.cancelSettingsRecovery = function () { settingsPlayback = null; };
  function settingsAncestor(target, selector) {
    try { return target && target.closest ? target.closest(selector) : null; } catch (e) { return null; }
  }
  function settingsInteraction(event) {
    var target = event && (event.target || event.srcElement);
    var gear = settingsAncestor(target, SETTINGS_GEAR_SELECTOR);
    // The dimmed area around the sheet belongs to the menu too.
    var menu = settingsAncestor(target, AUTOHIDE_MENU_SELECTOR + ', bottom-sheet-container');
    var pauseControl = settingsAncestor(target, '.ytp-play-button, .ytp-large-play-button, .onlyu-mini-pause');
    if (pauseControl && !menu) { settingsPlayback = null; return; }
    if (gear) {
      var video = mainVideo();
      if (video && !video.paused && !video.ended) {
        settingsPlayback = { video: video, page: settingsPageKey(), at: Date.now(), attempts: 0 };
      } else if (event.type === 'pointerdown') { settingsPlayback = null; }
    } else if (!menu) {
      settingsPlayback = null;
    } else if (settingsPlayback) {
      settingsPlayback.at = Date.now();
    }
  }

  // Why a settings pause must be left alone, or null to resume.
  function settingsSkipReason(session) {
    var video = session.video;
    if (mainVideo() !== video) { return 'video replaced'; }
    if (settingsPageKey() !== session.page) { return 'page changed'; }
    if (video.ended) { return 'ended'; }
    if (!hasOpenPlaybackMenu() && Date.now() - session.at > 900) { return 'menu closed'; }
    var bg = window.__onlyuBg;
    if (bg && bg.isExplicitlyPaused && bg.isExplicitlyPaused()) { return 'user paused'; }
    if (appLeaving()) { return 'app leaving'; }
    try {
      var handoff = window.__onlyuHandoff;
      if (handoff && typeof handoff.active === 'function' && handoff.active()) { return 'handoff active'; }
    } catch (e) {}
    if (video.webkitDisplayingFullscreen || video.webkitPresentationMode === 'fullscreen') { return 'fullscreen'; }
    return null;
  }

  function recoverSettingsPause(event) {
    var session = settingsPlayback;
    if (!session || event.target !== session.video) { return; }
    if (session.attempts >= 3) { log('info', 'settings pause -> skipped (attempt limit)'); return; }
    setTimeout(function () {
      if (settingsPlayback !== session || !session.video.paused) { return; }
      var reason = settingsSkipReason(session);
      if (reason) { log('info', 'settings pause -> skipped (' + reason + ')'); return; }
      session.attempts++;
      log('info', 'settings pause -> resuming (attempt ' + session.attempts + ')');
      function failed(error) { log('warn', 'settings pause: play() failed (' + ((error && error.name) || error) + ')'); }
      try {
        var result = session.video.play();
        if (result && result.catch) { result.catch(failed); }
      } catch (e) { failed(e); }
    }, 100);
  }

  function installTopControls() {
    // Capture the first instance only (fullscreen.js loads before miniplayer.js).
    try { if (window.__onlyuTopControls && window.__onlyuTopControls.__onlyu) { return; } } catch (e) {}
    try {
      window.__onlyuTopControls = {
        __onlyu: true, version: 3,
        place: function () { try { placeTopControls(false); } catch (e) {} },
        hitTest: function () { try { hitTestTopRow('manual'); } catch (e) {} },
        show: function () { try { showPlaybackControls('api'); } catch (e) {} },
        hide: function () { try { cancelPlaybackHide(); applyPlaybackControlsHidden(true, 'api'); } catch (e) {} },
        refresh: function () { try { refreshPlaybackControls('api'); } catch (e) {} }
      };
    } catch (e) {}
    topCtl.installedAt = Date.now();

    // Press handling (capture, before any YouTube handler):
    //   - any press inside the player shows both control groups;
    //   - while the press is held the auto-hide timer is suspended (scrubbing / menus);
    //   - on release, while playing, both groups hide again after the delay.
    var pressTypes = ['pointerdown', 'mousedown', 'touchstart'];
    for (var p = 0; p < pressTypes.length; p++) {
      try { document.addEventListener(pressTypes[p], onPlaybackPress, true); } catch (e) {}
    }
    var moveTypes = ['pointermove', 'mousemove', 'touchmove'];
    for (var m = 0; m < moveTypes.length; m++) {
      try { document.addEventListener(moveTypes[m], onPlaybackMove, true); } catch (e) {}
    }
    var releaseTypes = ['pointerup', 'pointercancel', 'mouseup', 'touchend', 'touchcancel'];
    for (var r = 0; r < releaseTypes.length; r++) {
      try { document.addEventListener(releaseTypes[r], onPlaybackRelease, true); } catch (e) {}
    }
    try { document.addEventListener('click', onPlaybackClick, true); } catch (e) {}
    try {
      document.addEventListener('pointerdown', settingsInteraction, true);
      document.addEventListener('click', settingsInteraction, true);
      document.addEventListener('pause', recoverSettingsPause, true);
      document.addEventListener('keydown', function (event) {
        if (event.key === ' ' || event.key === 'k' || event.key === 'MediaPlayPause') { settingsPlayback = null; }
      }, true);
      document.addEventListener('yt-navigate-start', function () { settingsPlayback = null; }, true);
    } catch (e) {}
    // Actual press diagnostics (throttled): the element the finger hit, and whether it is
    // one of the top controls. `press target=… kind=…` on a portal control confirms the
    // portal is on top; `hit=div.player-controls-background` in the hit test means it is not.
    try {
      document.addEventListener('pointerdown', function (event) {
        var now = Date.now();
        if (now - (topCtl.lastPressLogAt || 0) < 1500) { return; }
        var t = event && (event.target || event.srcElement);
        if (!isInPlayer(t)) { return; }
        topCtl.lastPressLogAt = now;
        var inPortal = !!(t && t.closest && t.closest('[' + TOP_LAYER_ATTR + '="1"]'));
        log('debug', 'press target=' + describeNode(t) + ' video=' + String(isVideoSurface(t)) +
          ' kind=' + String(classifyTopControl(t) || (isOnlyuNode(t) ? 'onlyu' : '-')) +
          ' portal=' + String(inPortal) +
          ' xy=' + Math.round(event.clientX || 0) + ',' + Math.round(event.clientY || 0) +
          ' shown=' + String(topCtl.shown));
      }, true);
    } catch (e) {}
    try {
      document.addEventListener('yt-navigate-finish', function () {
        armLayer();
        topCtl.scanned = false;
        topCtl.retryCount = 0;
        placeTopControls(true);
        refreshPlaybackControls('navigation');
      }, true);
    } catch (e) {}
    try {
      window.addEventListener('resize', function () {
        placeTopControls(false, true);
        refreshPlaybackControls('resize');
      }, true);
    } catch (e) {}
    try { document.addEventListener('play', onPlaybackPlay, true); } catch (e) {}
    try { document.addEventListener('playing', function () { armPlaybackHide('playing'); }, true); } catch (e) {}
    try { document.addEventListener('pause', onPlaybackPause, true); } catch (e) {}
    try { document.addEventListener('ended', onPlaybackPause, true); } catch (e) {}
    try {
      setTimeout(armLayer, 0);
      setTimeout(armLayer, 500);
      every(armLayer, 2000);
    } catch (e) {}
    // Re-home after YouTube re-renders the overlay (new .player-controls-content / controls).
    try {
      var pendingPortal = 0;
      var portalObserver = new MutationObserver(function (records) {
        if (changesElements(records)) { topCtl.dirty = true; }
        var now = Date.now();
        if (now - (pendingPortal || 0) < 400) { return; }
        pendingPortal = now;
        setTimeout(function () { pendingPortal = 0; try { placeTopControls(false); } catch (e) {} }, 120);
      });
      portalObserver.observe(document.documentElement || document, { childList: true, subtree: true });
    } catch (e) {}
  }

  try { installTopControls(); } catch (e) {}

  // background.js calls this once the app is active again: placement is skipped while away.
  fs.placeControls = function () {
    ensurePipButton(true);
    placeTopControls(false, true);
  };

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
    reconcileFullscreenState('sweep');
  }

  try { document.addEventListener('DOMContentLoaded', sweep); } catch (e) {}
  try { window.addEventListener('load', sweep); } catch (e) {}
  try {
    document.addEventListener('yt-navigate-finish', sweep);
    document.addEventListener('yt-page-data-updated', sweep);
    document.addEventListener('play', function () { allowPiPAll(); scheduleEnsurePiPButton(true); }, true);
    document.addEventListener('loadedmetadata', function () { allowPiPAll(); scheduleEnsurePiPButton(true); }, true);
  } catch (e) {}

  every(sweep, 2000);
  if (document.readyState === 'loading') {
    try { document.addEventListener('readystatechange', sweep); } catch (e) {}
  } else {
    sweep();
  }

  post({ type: 'scriptInstalled', script: 'fullscreen', version: VERSION });
})();
