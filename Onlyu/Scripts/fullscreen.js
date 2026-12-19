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

  function ensureStyle() {
    if (document.getElementById && document.getElementById(STYLE_ID)) { return; }
    var parent = document.head || document.documentElement;
    if (!parent || !document.createElement) { return; }
    try {
      var style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = [
        '.onlyu-pip-button { vertical-align: top !important; position: relative !important; }',
        '.onlyu-pip-button svg { position: absolute; top: 50%; left: 50%; width: 24px; height: 24px;',
        '  margin: -12px 0 0 -12px; pointer-events: none; display: block; }',
        '.onlyu-pip-button[data-onlyu-pip-active="1"] { color: #f00 !important; }',
        '.onlyu-pip-button[data-onlyu-pip-active="1"] svg rect.onlyu-pip-frame { stroke: #f00 !important; }',
        '.onlyu-pip-button[data-onlyu-pip-active="1"] svg rect.onlyu-pip-inner { fill: #f00 !important; }'
      ].join('\n');
      parent.appendChild(style);
    } catch (e) {}
  }

  function pipButtonInnerHTML() {
    // Standard PiP glyph: an outlined screen with a filled mini screen in the bottom-right.
    return '<svg viewBox="0 0 24 24" focusable="false" aria-hidden="true">' +
      '<rect class="onlyu-pip-frame" x="2" y="4" width="20" height="16" rx="2" ry="2" ' +
      'fill="none" stroke="#fff" stroke-width="1.7"></rect>' +
      '<rect class="onlyu-pip-inner" x="11.5" y="12" width="8.5" height="5.5" rx="1" ry="1" fill="#fff"></rect>' +
      '</svg>';
  }

  function onPipButtonClick(event) {
    if (event) {
      try { event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); } catch (e) {}
    }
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

  function findCCButton() {
    try {
      return document.querySelector('#movie_player .ytp-subtitles-button') ||
        document.querySelector('.ytp-subtitles-button') ||
        document.querySelector('button[aria-label*="caption" i]') ||
        document.querySelector('button[aria-label*="subtitle" i]');
    } catch (e) { return null; }
  }

  function ensurePipButton() {
    ensureStyle();
    var cc = findCCButton();
    var rightControls = null;
    try {
      rightControls = document.querySelector('#movie_player .ytp-right-controls') ||
        document.querySelector('.ytp-right-controls');
    } catch (e) {}

    // Preferred location: the control bar that owns the CC button, immediately before it.
    var container = (cc && cc.parentNode) ? cc.parentNode : rightControls;
    if (!container) { return; }

    var buttons;
    try { buttons = document.querySelectorAll('[' + PIP_BUTTON_ATTR + '="1"]'); } catch (e) { buttons = []; }
    var button = null;
    for (var i = 0; i < buttons.length; i++) {
      var existing = buttons[i];
      if (existing.parentNode === container && (!cc || existing.nextElementSibling === cc || existing.nextSibling === cc)) {
        button = existing;
      } else if (existing.parentNode) {
        try { existing.parentNode.removeChild(existing); } catch (e) {}
      }
    }

    if (!button) {
      try {
        button = document.createElement('button');
        button.type = 'button';
        button.className = 'ytp-button onlyu-pip-button';
        button.setAttribute(PIP_BUTTON_ATTR, '1');
        button.setAttribute('aria-label', 'Picture in picture');
        button.setAttribute('title', 'Picture in picture');
        button.setAttribute('aria-pressed', 'false');
        button.innerHTML = pipButtonInnerHTML();
        button.addEventListener('click', onPipButtonClick, true);
        if (cc && cc.parentNode === container) {
          container.insertBefore(button, cc);
        } else {
          container.appendChild(button);
        }
        log('info', 'PiP button added before ' + (cc ? 'CC button' : 'control bar end'));
      } catch (e) {
        log('warn', 'PiP button insert failed: ' + e);
        return;
      }
    }
    updateButtonState();
  }

  // Re-insert after YouTube re-renders the player / navigates between videos.
  var ensureScheduled = false;
  function scheduleEnsurePiPButton() {
    if (ensureScheduled) { return; }
    ensureScheduled = true;
    setTimeout(function () {
      ensureScheduled = false;
      try { ensurePipButton(); } catch (e) {}
    }, 120);
  }

  try {
    var observer = new MutationObserver(function () {
      allowPiPAll();
      scheduleEnsurePiPButton();
    });
    observer.observe(document.documentElement || document, { childList: true, subtree: true });
  } catch (e) {}

  function sweep() {
    allowPiPAll();
    ensurePipButton();
  }

  try { document.addEventListener('DOMContentLoaded', sweep); } catch (e) {}
  try { window.addEventListener('load', sweep); } catch (e) {}
  try {
    document.addEventListener('yt-navigate-finish', sweep);
    document.addEventListener('yt-page-data-updated', sweep);
    document.addEventListener('play', function () { allowPiPAll(); scheduleEnsurePiPButton(); }, true);
    document.addEventListener('loadedmetadata', function () { allowPiPAll(); scheduleEnsurePiPButton(); }, true);
  } catch (e) {}

  setInterval(sweep, 1200);
  if (document.readyState === 'loading') {
    try { document.addEventListener('readystatechange', sweep); } catch (e) {}
  } else {
    sweep();
  }

  post({ type: 'scriptInstalled', script: 'fullscreen', version: VERSION });
})();
