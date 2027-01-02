// Onlyu — native-player.js
// Injection: document end, top frame. Active on the watch web view only.
// Spec: docs/USERSCRIPTS.md §11. Native side: App/NativePlayer.swift.
//
// The page half of the native player, which is the default: the "native player" button in the
// video's top row, the hand-over of the current video to the native player and back, and the
// video's details (chapters, preview frames, suggestion) for that player's controls. The web
// video is only used when the user chooses it, so it can also be held paused meanwhile.
//
// When Apple's player can't have a video (live, copy-protected, or everything else failed), the
// page draws the picture and App/PagePlayer.swift puts Onlyu's controls over it: state 'page'.
(function () {
  'use strict';

  var VERSION = '0.10.0';
  var SCRIPT = 'native-player';
  var BUTTON_ATTR = 'data-onlyu-native-button';
  var LAYER_SELECTOR = '[data-onlyu-top-controls="1"]';
  var STYLE_ID = 'onlyu-native-player-style';
  var REPORT_MS = 500;
  var PICTURE_CLASS = 'onlyu-page-picture';
  var NEEDS_CLASS = 'onlyu-page-needs';
  var FILLS_CLASS = 'onlyu-page-fullscreen';
  var PICTURE = 'html.' + PICTURE_CLASS;
  var NO_NEED = ':not(.' + NEEDS_CLASS + ')';
  var FILLS = 'html.' + FILLS_CLASS;
  var ENSURE_MS = 1000;

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuNativePlayer) { return; }

  var HOST_RE = /(^|\.)youtube\.com$/;
  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
  if (!isTopFrame || window.__onlyuRole !== 'watch' || !HOST_RE.test(String(location.hostname || ''))) {
    window.__onlyuNativePlayer = { version: VERSION, passive: true };
    return;
  }

  // 'idle' (web player), 'loading' (stream requested by the button), 'active' (the native player
  // shows), 'held' (paused while native loads, or until the web player takes over a failure) or
  // 'page' (the web video plays under Onlyu's controls).
  var state = 'idle';
  var reportTimer = null;
  var lastRect = '';
  // Off while the native player is in full screen or on the card, away from its place on the page.
  var followsRect = true;

  function videoIdNow() {
    try {
      if (location.pathname !== '/watch') { return ''; }
      var match = String(location.search || '').match(/[?&]v=([A-Za-z0-9_-]{6,20})/);
      return match ? match[1] : '';
    } catch (e) { return ''; }
  }

  function mainVideo() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function playerData() {
    try {
      var player = document.getElementById('movie_player');
      return (player && player.getVideoData && player.getVideoData()) || null;
    } catch (e) { return null; }
  }

  // Live streams have no seekable stream of the kind Apple's player is given here.
  function isLive() {
    var data = playerData();
    if (data && data.isLive) { return true; }
    var video = mainVideo();
    if (video && video.duration === Infinity) { return true; }
    // Known before the player has begun.
    var answer = playerResponse();
    return !!(answer && answer.videoDetails && answer.videoDetails.isLive);
  }

  function playerResponse() {
    return response('getPlayerResponse', 'ytInitialPlayerResponse', function (r) {
      return r.videoDetails.videoId;
    }, videoIdNow());
  }

  // After a navigation inside the page its player can still have the previous video, and only the
  // page says that this one isn't available. What the previous page showed may be there for a moment.
  var errorSeen = { id: '', at: 0 };
  function showsError() {
    var box = document.querySelector('.player-error-overlay');
    var rect = box && box.getBoundingClientRect();
    if (!rect || rect.height < 2) { errorSeen.id = ''; return false; }
    var id = videoIdNow();
    if (errorSeen.id !== id) { errorSeen = { id: id, at: Date.now() }; }
    return Date.now() - errorSeen.at >= 700;
  }

  // The player has this page's video, as far as it says.
  function playerIsHere() {
    var data = playerData();
    return !(data && data.video_id && data.video_id !== videoIdNow());
  }

  // YouTube's page says something instead of playing: signed out, age, a warning, not available.
  function isUnplayable() {
    if (showsError()) { return true; }
    var answer = playerResponse();
    var status = answer && answer.playabilityStatus && answer.playabilityStatus.status;
    return !!status && status !== 'OK';
  }

  function offered() {
    if (!videoIdNow() || isLive()) { return false; }
    try { return !document.documentElement.classList.contains('onlyu-miniplayer'); } catch (e) { return true; }
  }

  // ===========================================================================
  // Button (fullscreen.js places it after the chevron)
  // ===========================================================================

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) { return; }
    var parent = document.head || document.documentElement;
    if (!parent) { return; }
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '[' + BUTTON_ATTR + '="1"] {',
      '  border: 0 !important; padding: 0 !important; color: #fff !important;',
      '  -webkit-tap-highlight-color: transparent !important;',
      '}',
      '[' + BUTTON_ATTR + '="1"][aria-busy="true"] { animation: onlyu-native-pulse 0.8s ease-in-out infinite alternate !important; }',
      '@keyframes onlyu-native-pulse { from { opacity: 1; } to { opacity: 0.3; } }',
      'html.onlyu-miniplayer [' + BUTTON_ATTR + '="1"] { display: none !important; }',
      // Onlyu's own controls are over the picture: its old top row and the card's buttons go, and
      // YouTube's whole control layer, so that a button it renames can't come through. Captions
      // are drawn in the player and stay.
      PICTURE + ' .onlyu-miniplayer-controls,',
      PICTURE + '.onlyu-controls [data-onlyu-top-controls="1"],',
      PICTURE + '.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind],',
      PICTURE + NO_NEED + ' #player-control-container,',
      PICTURE + NO_NEED + ' #player-control-overlay,',
      PICTURE + NO_NEED + ' #player-endscreen-container,',
      PICTURE + NO_NEED + ' #movie_player .html5-video-container ~ *:not(.ytp-caption-window-container) {',
      '  display: none !important; visibility: hidden !important; opacity: 0 !important;',
      '  pointer-events: none !important;',
      '}',
      // Full screen: this web view is all there is on screen. Two IDs, to beat miniplayer.js's
      // in-flow rule for the same box.
      FILLS + ', ' + FILLS + ' body { overflow: hidden !important; background: #000 !important; }',
      FILLS + ' body #player-container-id#player-container-id {',
      '  position: fixed !important; top: 0 !important; left: 0 !important; right: auto !important;',
      '  bottom: auto !important; width: 100vw !important; height: 100vh !important;',
      '  max-width: none !important; max-height: none !important; margin: 0 !important;',
      '  padding: 0 !important; transform: none !important; background: #000 !important;',
      '  z-index: 2147482000 !important;',
      '}',
      FILLS + ' #player-container-id #player, ' + FILLS + ' #player-container-id #movie_player,',
      FILLS + ' #player-container-id .html5-video-container {',
      '  position: absolute !important; top: 0 !important; left: 0 !important;',
      '  width: 100% !important; height: 100% !important; max-height: none !important;',
      '  padding: 0 !important; aspect-ratio: auto !important;',
      '}',
      FILLS + ' #player-container-id video {',
      '  top: 0 !important; left: 0 !important; width: 100% !important; height: 100% !important;',
      '  object-fit: contain !important; transform: none !important;',
      '}'
    ].join('\n');
    parent.appendChild(style);
  }

  function icon() {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('aria-hidden', 'true');
    // A screen with a play triangle.
    var path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm0 2v10h16V6H4zm6 2l5 3-5 3V8zM8 20h8v2H8v-2z');
    path.setAttribute('fill', '#fff');
    svg.appendChild(path);
    return svg;
  }

  // As with the chevron, the press must not reach YouTube's tap surface under the button.
  function swallow(event) {
    event.stopPropagation();
  }

  var lastTapAt = 0;
  var touchStart = null;

  function onTouchStart(event) {
    var touch = event && event.touches && event.touches[0];
    touchStart = touch ? { x: touch.clientX, y: touch.clientY, at: Date.now() } : null;
  }

  // WebKit can withhold the click after a press whose events were swallowed.
  function onTouchEnd(event) {
    var start = touchStart;
    touchStart = null;
    var touch = event && event.changedTouches && event.changedTouches[0];
    if (!start || !touch || Date.now() - start.at > 800) { return; }
    if (Math.abs(touch.clientX - start.x) > 16 || Math.abs(touch.clientY - start.y) > 16) { return; }
    tap();
  }

  function onClick(event) {
    event.stopPropagation();
    event.preventDefault();
    tap();
  }

  function createButton() {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'onlyu-native-button';
    button.setAttribute(BUTTON_ATTR, '1');
    button.setAttribute('aria-label', 'Use native player');
    button.setAttribute('title', 'Use native player');
    button.appendChild(icon());
    var pressEvents = ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup'];
    for (var i = 0; i < pressEvents.length; i++) {
      button.addEventListener(pressEvents[i], swallow, true);
    }
    button.addEventListener('touchstart', onTouchStart, true);
    button.addEventListener('touchend', onTouchEnd, true);
    button.addEventListener('click', onClick, true);
    return button;
  }

  function ensureButton() {
    var button = document.querySelector('[' + BUTTON_ATTR + '="1"]');
    if (!offered()) {
      if (button && button.parentNode) { button.parentNode.removeChild(button); }
      return;
    }
    // fullscreen.js owns the row; without it there is nowhere to put the button yet.
    var layer = document.querySelector(LAYER_SELECTOR);
    if (!layer) { return; }
    ensureStyle();
    var added = false;
    if (!button) {
      button = createButton();
      added = true;
    }
    if (button.parentNode !== layer) {
      layer.appendChild(button);
      added = true;
    }
    button.setAttribute('aria-busy', state === 'loading' ? 'true' : 'false');
    if (added || !button.getAttribute('data-onlyu-top-x')) {
      var top = window.__onlyuTopControls;
      if (top && typeof top.place === 'function') { try { top.place(); } catch (e) {} }
    }
  }

  // ===========================================================================
  // Position, for Apple's player to sit on
  // ===========================================================================

  // Document coordinates, so the native view can live in the scroll view and scroll along.
  function playerRect() {
    var box = document.getElementById('player-container-id') || document.getElementById('movie_player');
    if (!box) { return null; }
    var r = box.getBoundingClientRect();
    if (!r || r.width < 2 || r.height < 2) { return null; }
    return {
      x: Math.round(r.left + (window.scrollX || 0)),
      y: Math.round(r.top + (window.scrollY || 0)),
      width: Math.round(r.width),
      height: Math.round(r.height),
      viewportWidth: window.innerWidth || 0
    };
  }

  function message(action) {
    var isHere = playerIsHere();
    var data = (isHere && playerData()) || {};
    var video = isHere ? mainVideo() : null;
    var config = window.ytcfg && typeof window.ytcfg.get === 'function' ? window.ytcfg : null;
    var payload = {
      type: 'nativePlayer',
      action: action,
      videoId: videoIdNow(),
      title: data.title || '',
      channel: data.author || '',
      time: video && isFinite(video.currentTime) ? video.currentTime : 0,
      rate: video && isFinite(video.playbackRate) ? video.playbackRate : 1,
      hl: (config && config.get('HL')) || '',
      gl: (config && config.get('GL')) || ''
    };
    var rect = playerRect();
    if (rect) {
      for (var key in rect) {
        if (Object.prototype.hasOwnProperty.call(rect, key)) { payload[key] = rect[key]; }
      }
    }
    return payload;
  }

  function tap() {
    var now = Date.now();
    if (now - lastTapAt < 600 || state !== 'idle' || !offered()) { return; }
    lastTapAt = now;
    var payload = message('request');
    log('info', 'native player tapped at ' + Math.round(payload.time) + 's');
    post(payload);
  }

  var lastFullscreenAt = 0;

  // fullscreen.js asks this before opening iOS's player, which would show the paused web video
  // (the pull-down on the title, §44). True means the native player takes the request.
  function fullscreen() {
    if (state !== 'active' && state !== 'page') { return false; }
    var now = Date.now();
    if (now - lastFullscreenAt >= 600) {
      lastFullscreenAt = now;
      post(message('fullscreen'));
    }
    return true;
  }

  function reportRect() {
    if ((state !== 'active' && state !== 'page') || !followsRect) { return; }
    var rect = playerRect();
    if (!rect) { return; }
    var key = [rect.x, rect.y, rect.width, rect.height, rect.viewportWidth].join(',');
    if (key === lastRect) { return; }
    lastRect = key;
    post(message('rect'));
  }

  function followRect(on) {
    followsRect = !!on;
    // Reported again even if it is where it was.
    lastRect = '';
    reportRect();
    return true;
  }

  function setState(next) {
    state = next === 'loading' || next === 'active' || next === 'held' || next === 'page' ? next : 'idle';
    if (reportTimer !== null) { clearInterval(reportTimer); reportTimer = null; }
    lastRect = '';
    if (state !== 'active' && state !== 'page') { followsRect = true; }
    // Also when active: a page that reloaded under the native player is playing again.
    if (state === 'active' || state === 'held') { pauseWeb(); }
    if (state === 'active') {
      reportRect();
      reportTimer = setInterval(reportRect, REPORT_MS);
    }
    // While native loads the next video as well, so that YouTube's controls don't show in between.
    setClass(PICTURE_CLASS, state === 'page' || state === 'held');
    setClass(NEEDS_CLASS, false);
    lastPage = '';
    suggested = '';
    if (state === 'page') {
      ensureStyle();
      reportRect();
      reportPage();
      reportTimer = setInterval(pageTick, REPORT_MS);
    } else {
      loops = false;
    }
    ensureButton();
    return true;
  }

  // ===========================================================================
  // The page draws the picture, under Onlyu's controls (App/PagePlayer.swift)
  // ===========================================================================

  var lastPage = '';
  var lastPageAt = 0;
  var loops = false;
  var pickedQuality = 0;
  var suggested = '';
  var QUALITIES = { highres: 4320, hd2160: 2160, hd1440: 1440, hd1080: 1080, hd720: 720, large: 480,
    medium: 360, small: 240, tiny: 144 };

  function setClass(name, on) {
    try { document.documentElement.classList.toggle(name, !!on); } catch (e) {}
  }

  function moviePlayer() { return document.getElementById('movie_player'); }

  function showsAd() {
    try {
      var player = moviePlayer();
      if (player && typeof player.getAdState === 'function' && player.getAdState() === 1) { return true; }
      return !!(player && player.classList && player.classList.contains('ad-showing'));
    } catch (e) { return false; }
  }

  // Only YouTube's own buttons can answer what is on the picture now.
  function needsPage() {
    var data = playerData() || {};
    return showsAd() || isUnplayable() || !!data.errorCode;
  }

  function isInPiP() {
    var fs = window.__onlyuFs;
    try { return !!(fs && typeof fs.isInPiP === 'function' && fs.isInPiP()); } catch (e) { return false; }
  }

  function bufferedTo(video) {
    try {
      for (var i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= video.currentTime && video.currentTime <= video.buffered.end(i)) {
          return video.buffered.end(i);
        }
      }
    } catch (e) {}
    return 0;
  }

  // Sent when something changed, and once a second while it plays.
  function reportPage() {
    if (state !== 'page') { return; }
    var needs = needsPage();
    setClass(NEEDS_CLASS, needs);
    var video = playerIsHere() ? mainVideo() : null;
    var payload = message('page');
    payload.playing = !!video && !video.paused && !video.ended;
    payload.waiting = payload.playing && video.readyState < 3;
    payload.ended = !!video && !!video.ended;
    payload.duration = video && isFinite(video.duration) ? video.duration : 0;
    payload.buffered = video ? bufferedTo(video) : 0;
    payload.live = isLive();
    payload.needs = needs;
    payload.picture = !!video && video.readyState >= 2;
    payload.pip = isInPiP();
    payload.next = payload.ended ? suggested : '';
    var key = [payload.videoId, payload.title, payload.playing, payload.waiting, payload.ended, payload.duration,
      payload.rate, payload.live, needs, payload.picture, payload.pip, payload.next, payload.playing ? '' : payload.time].join('|');
    var now = Date.now();
    if (key === lastPage && (!payload.playing || now - lastPageAt < 900)) { return; }
    lastPage = key;
    lastPageAt = now;
    post(payload);
  }

  // YouTube's end screen counts down to a video of its own. Onlyu's queue and autoplay decide here.
  function cancelAutoplay() {
    var video = mainVideo();
    if (!video || !video.ended) { return; }
    var button = document.querySelector('player-endscreen [data-has-timer-countdown="true"] button');
    if (!button) { return; }
    // The one thing it knows that the page's data sometimes doesn't.
    var link = document.querySelector('player-endscreen a[href*="/watch?"]');
    var match = String((link && link.getAttribute('href')) || '').match(/[?&]v=([A-Za-z0-9_-]{6,20})/);
    suggested = match ? match[1] : '';
    log('info', 'YouTube\'s autoplay cancelled');
    button.click();
  }

  function pageTick() {
    var video = mainVideo();
    if (video && video.loop !== loops) { video.loop = loops; }
    cancelAutoplay();
    reportRect();
    reportPage();
  }

  function onMedia(event) {
    if (state !== 'page' || !event || event.target !== mainVideo()) { return; }
    if (event.type === 'ended') { cancelAutoplay(); }
    reportPage();
  }
  ['play', 'playing', 'pause', 'waiting', 'seeked', 'ended', 'ratechange', 'durationchange', 'loadeddata',
    'webkitpresentationmodechanged'].forEach(function (type) {
    document.addEventListener(type, onMedia, true);
  });

  // YouTube takes this class off when its player fills the view. The queue, the card and the
  // readiness check know the watch page's player by it, and would miss that the video ended.
  var stickyObserver = null;
  function keepSticky(on) {
    if (stickyObserver) { stickyObserver.disconnect(); stickyObserver = null; }
    var box = document.getElementById('player-container-id');
    if (!on || !box || !window.MutationObserver) { return; }
    var put = function () {
      if (!box.classList.contains('sticky-player')) { box.classList.add('sticky-player'); }
    };
    stickyObserver = new window.MutationObserver(put);
    stickyObserver.observe(box, { attributes: true, attributeFilter: ['class'] });
    put();
  }

  // The web view is in full screen, or back on the page where it was scrolled to.
  var scrolledTo = 0;
  function fillScreen(on) {
    if (on) { ensureStyle(); scrolledTo = window.scrollY || 0; }
    setClass(FILLS_CLASS, on);
    keepSticky(on);
    if (!on && scrolledTo) { try { window.scrollTo(0, scrolledTo); } catch (e) {} }
    return true;
  }

  // Also after the page reloaded, which forgets it.
  function keepPage() {
    if (state !== 'page') { setState('page'); }
    return true;
  }

  function captionTracks(player) {
    try {
      if (typeof player.loadModule === 'function') { player.loadModule('captions'); }
      return player.getOption('captions', 'tracklist', { includeAsr: true }) || [];
    } catch (e) { return []; }
  }

  // What the page's player can be asked for, as JSON. Empty lists: nothing.
  function menu(videoId) {
    if (videoIdNow() !== videoId) { return null; }
    var answer = { qualities: [], quality: 0, playing: 0, captions: [], caption: -1 };
    var player = moviePlayer();
    try {
      answer.qualities = (player.getAvailableQualityLevels() || []).map(function (level) {
        return QUALITIES[level];
      }).filter(Boolean);
      answer.playing = QUALITIES[player.getPlaybackQuality()] || 0;
      if (answer.qualities.indexOf(pickedQuality) >= 0) { answer.quality = pickedQuality; }
    } catch (e) {}
    try {
      var tracks = captionTracks(player);
      var current = tracks.length ? player.getOption('captions', 'track') || {} : {};
      tracks.forEach(function (track, index) {
        answer.captions.push(track.displayName || track.languageName || track.languageCode || '');
        if (current.languageCode === track.languageCode && (current.kind || '') === (track.kind || '') &&
            (current.name || '') === (track.name || '')) { answer.caption = index; }
      });
    } catch (e) {}
    return JSON.stringify(answer);
  }

  function setQuality(height) {
    var player = moviePlayer();
    var pick = 'auto';
    for (var level in QUALITIES) { if (QUALITIES[level] === height) { pick = level; } }
    player.setPlaybackQualityRange(pick, pick);
    pickedQuality = pick === 'auto' ? 0 : height;
  }

  // One of Onlyu's controls was used. False if the page couldn't do it.
  function control(videoId, name, value) {
    var video = mainVideo();
    var bg = window.__onlyuBg;
    var fs = window.__onlyuFs;
    if (state !== 'page' || videoIdNow() !== videoId || !video || !bg) { return false; }
    try {
      switch (name) {
        case 'play': bg.remotePlay(); break;
        case 'pause': bg.remotePause(); break;
        case 'seek': seek(value); break;
        case 'speed':
          var player = moviePlayer();
          if (player && typeof player.setPlaybackRate === 'function') { player.setPlaybackRate(value); }
          video.playbackRate = value;
          break;
        case 'loop': loops = !!value; video.loop = loops; break;
        case 'quality': setQuality(value); break;
        case 'caption': moviePlayer().setOption('captions', 'track', captionTracks(moviePlayer())[value] || {}); break;
        case 'pip': if (isInPiP()) { fs.exitPiP(); } else if (!fs.enterPiP()) { return false; } break;
        default: return false;
      }
    } catch (e) {
      log('warn', name + ' threw (' + e + ')');
      return false;
    }
    reportPage();
    return true;
  }

  // ===========================================================================
  // Hand-over and back
  // ===========================================================================

  // Pauses the web video with background.js's strict pause, which its background and return
  // logic already respect, and says where it was.
  function handover(videoId) {
    var video = mainVideo();
    var bg = window.__onlyuBg;
    if (!video || !bg || typeof bg.remotePause !== 'function' || videoIdNow() !== videoId) {
      return JSON.stringify({ ok: false });
    }
    var answer = {
      ok: true,
      time: isFinite(video.currentTime) ? video.currentTime : 0,
      playing: !video.paused && !video.ended,
      rate: isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1
    };
    bg.remotePause();
    return JSON.stringify(answer);
  }

  // Where YouTube resumes this video, which its data says before the video is there. Null: not said.
  function startAt(videoId) {
    var data = response('getPlayerResponse', 'ytInitialPlayerResponse', function (r) {
      return r.videoDetails.videoId;
    }, videoId);
    var config = data && data.playerConfig && data.playerConfig.playbackStartConfig;
    var seconds = config ? Number(config.startSeconds) : NaN;
    return isFinite(seconds) && seconds > 0 ? seconds : null;
  }

  // What native needs to start by itself: where the player is, and whether it has begun, so
  // the position it takes over is the one YouTube resumed at.
  function snapshot(videoId) {
    var video = mainVideo();
    if (videoIdNow() !== videoId) { return null; }
    var payload = message('snapshot');
    if (showsError()) {
      payload.live = false;
      payload.unplayable = true;
      payload.started = false;
      payload.startAt = null;
      return JSON.stringify(payload);
    }
    if (!video || !playerIsHere()) { return null; }
    payload.live = isLive();
    payload.unplayable = isUnplayable();
    // A video that is held, or paused under native, never plays, so having data is as far as it gets.
    payload.started = video.readyState >= 2 &&
      (state === 'held' || state === 'active' || !video.paused || video.currentTime > 0);
    payload.startAt = startAt(videoId);
    return JSON.stringify(payload);
  }

  function pauseWeb() {
    var bg = window.__onlyuBg;
    if (mainVideo() && bg && typeof bg.remotePause === 'function') { bg.remotePause(); }
  }

  // While the native player shows or the page is held, the web video stays paused: a video it
  // loads by itself (the next one, say) would otherwise play underneath.
  function holdPaused(event) {
    if ((state === 'active' || state === 'held') && event && event.target === mainVideo()) { pauseWeb(); }
  }
  document.addEventListener('play', holdPaused, true);

  // YouTube's player keeps its own position and returns to it on play if only the video element
  // was moved, so it is told as well.
  function seek(time) {
    try {
      var player = document.getElementById('movie_player');
      if (player && typeof player.seekTo === 'function') { player.seekTo(time, true); }
    } catch (e) { log('warn', 'player seek threw (' + e + ')'); }
    var bg = window.__onlyuBg;
    if (bg && typeof bg.remoteSeek === 'function') { bg.remoteSeek(time); }
  }

  // The page may have started this video behind the loading cover, where it is held silent,
  // and YouTube's player then keeps showing itself as muted.
  function unmute(video) {
    try {
      var player = document.getElementById('movie_player');
      if (player && typeof player.unMute === 'function') { player.unMute(); }
      video.muted = false;
    } catch (e) { log('warn', 'unmute threw (' + e + ')'); }
  }

  // `underControls`: Onlyu's controls are over the page's picture.
  function restore(videoId, time, playing, rate, underControls) {
    setState(underControls === true ? 'page' : 'idle');
    var video = mainVideo();
    var bg = window.__onlyuBg;
    // Nothing to play: what the page says shows under the chevron.
    if (state === 'page' && videoIdNow() === videoId && showsError()) { return true; }
    if (!video || !bg || videoIdNow() !== videoId) { return false; }
    // From here the web player's own reports are right.
    if (viewings[videoId]) { viewings[videoId].released = true; }
    if (isFinite(time) && time >= 0) { seek(time); }
    if (isFinite(rate) && rate > 0) { try { video.playbackRate = rate; } catch (e) {} }
    unmute(video);
    if (playing && typeof bg.remotePlay === 'function') { bg.remotePlay(); }
    pickedQuality = 0;
    reportPage();
    return true;
  }

  // ===========================================================================
  // Chapters, preview frames, suggestion and like state, from the page's own data
  // ===========================================================================

  // Every value stored under `key`, anywhere in the tree.
  function collect(node, key, out) {
    if (!node || typeof node !== 'object') { return out; }
    for (var name in node) {
      if (!Object.prototype.hasOwnProperty.call(node, name)) { continue; }
      if (name === key) { out.push(node[name]); } else { collect(node[name], key, out); }
    }
    return out;
  }

  function textOf(value) {
    if (!value) { return ''; }
    if (value.simpleText || value.content) { return String(value.simpleText || value.content); }
    return (value.runs || []).map(function (run) { return run.text || ''; }).join('');
  }

  // The player's answer, or the one the page loaded with; only if it is about this video.
  function response(method, initial, idOf, videoId) {
    var candidates = [];
    try {
      var player = document.getElementById('movie_player');
      if (player && typeof player[method] === 'function') { candidates.push(player[method]()); }
    } catch (e) {}
    candidates.push(window[initial]);
    for (var i = 0; i < candidates.length; i++) {
      try { if (candidates[i] && idOf(candidates[i]) === videoId) { return candidates[i]; } } catch (e) {}
    }
    return null;
  }

  function chaptersOf(next) {
    var list = [];
    var seen = {};
    function add(title, start) {
      if (!title || !isFinite(start) || start < 0 || seen[start]) { return; }
      seen[start] = true;
      list.push({ title: title, start: start });
    }
    collect(next.playerOverlays, 'chapterRenderer', []).forEach(function (chapter) {
      add(textOf(chapter.title), Number(chapter.timeRangeStartMillis) / 1000);
    });
    if (!list.length) {
      // Only the creator's chapters; "key moments" lists are not chapters.
      (next.engagementPanels || []).forEach(function (panel) {
        var section = panel && panel.engagementPanelSectionListRenderer;
        if (!section || !/description-chapters/.test(String(section.targetId || section.panelIdentifier || ''))) { return; }
        collect(section, 'macroMarkersListItemRenderer', []).forEach(function (item) {
          var watch = item.onTap && item.onTap.watchEndpoint;
          if (watch) { add(textOf(item.title), Number(watch.startTimeSeconds || 0)); }
        });
      });
    }
    return list.sort(function (a, b) { return a.start - b.start; });
  }

  // "base|w#h#count#cols#rows#intervalMs#name#sigh|..." one entry per size.
  function storyboardOf(data) {
    var renderer = data && data.storyboards && data.storyboards.playerStoryboardSpecRenderer;
    if (!renderer || !renderer.spec) { return null; }
    var parts = String(renderer.spec).split('|');
    var best = null;
    for (var i = 1; i < parts.length; i++) {
      var f = parts[i].split('#');
      // Only the sizes spread over numbered sheets; up to 200 px wide is enough for a preview.
      if (f.length < 8 || f[6].indexOf('$M') < 0) { continue; }
      var level = { index: i - 1, width: Number(f[0]), height: Number(f[1]), count: Number(f[2]),
        columns: Number(f[3]), rows: Number(f[4]), interval: Number(f[5]) / 1000, name: f[6], sigh: f[7] };
      if (!best || (level.width <= 200 && level.width > best.width)) { best = level; }
    }
    if (!best) { return null; }
    var url = parts[0].replace('$L', String(best.index)).replace('$N', best.name);
    return { width: best.width, height: best.height, count: best.count, columns: best.columns,
      rows: best.rows, interval: best.interval, url: url + '&sigh=' + best.sigh };
  }

  function upNextOf(next, videoId) {
    var autoplay = collect(next.contents, 'autoplayVideo', [])[0];
    var id = autoplay && autoplay.watchEndpoint && autoplay.watchEndpoint.videoId;
    if (!id || id === videoId) { return null; }
    var title = '';
    collect(next.contents, 'lockupViewModel', []).some(function (row) {
      if (row.contentId !== id) { return false; }
      var meta = row.metadata && row.metadata.lockupMetadataViewModel;
      title = textOf(meta && meta.title);
      return true;
    });
    return { id: id, title: title };
  }

  var LIKE_SELECTOR = 'like-button-view-model button';
  var DISLIKE_SELECTOR = 'dislike-button-view-model button';
  var COMMENTS_SELECTOR = 'yt-video-metadata-carousel-view-model[role="button"], [aria-label="Comments"]';
  var MORE_SELECTOR = 'yt-compactify-video-action-bar-view-model yt-overflow-menu-button-view-model button';
  // Rows of the overflow menu.
  var MENU_ROW_SELECTOR = 'yt-list-item-view-model button, ytm-menu-item button';

  function likeState() {
    function pressed(selector) {
      var button = document.querySelector(selector);
      return !!button && button.getAttribute('aria-pressed') === 'true';
    }
    if (pressed(LIKE_SELECTOR)) { return 'like'; }
    if (pressed(DISLIKE_SELECTOR)) { return 'dislike'; }
    return 'none';
  }

  function compact(number) {
    function short(value, suffix) {
      return (value < 10 ? Math.floor(value * 10) / 10 : Math.floor(value)) + suffix;
    }
    if (number >= 1e9) { return short(number / 1e9, 'B'); }
    if (number >= 1e6) { return short(number / 1e6, 'M'); }
    if (number >= 1e3) { return short(number / 1e3, 'K'); }
    return String(number);
  }

  // The counts YouTube's own buttons show; empty when it shows none.
  function counts() {
    var like = document.querySelector(LIKE_SELECTOR);
    var label = (like && like.getAttribute('aria-label')) || '';
    var number = label.match(/\d[\d,]*/);
    var comments = document.querySelector(COMMENTS_SELECTOR);
    var text = String((comments && comments.textContent) || '').match(/^\s*Comments\s*([\d.,]+[KMB]?)/);
    return {
      likes: number ? compact(Number(number[0].replace(/,/g, ''))) : '',
      comments: text ? text[1] : ''
    };
  }

  function currentLike(videoId) {
    return videoIdNow() === videoId ? likeState() : null;
  }

  // Presses the page's own button, so it is the signed-in account that likes. Returns the state
  // before the press; native asks again until the page shows the change.
  function rate(videoId, kind) {
    if (videoIdNow() !== videoId) { return null; }
    var button = document.querySelector(kind === 'dislike' ? DISLIKE_SELECTOR : LIKE_SELECTOR);
    if (!button) { return null; }
    var before = likeState();
    button.click();
    return before;
  }

  // "Save" is a row of the overflow menu, which takes a moment to open.
  function pressSave(videoId, attempts) {
    if (videoIdNow() !== videoId) { return; }
    var rows = document.querySelectorAll(MENU_ROW_SELECTOR);
    for (var i = 0; i < rows.length; i++) {
      if (/^\s*save\b(?!.*watch later)/i.test(String(rows[i].textContent || ''))) {
        rows[i].click();
        return;
      }
    }
    if (attempts > 1) { setTimeout(function () { pressSave(videoId, attempts - 1); }, 200); }
    else { log('warn', 'no Save row in the menu'); }
  }

  // Opens the page's own comments, save or overflow panel. False if its button isn't there.
  function openPanel(videoId, kind) {
    if (videoIdNow() !== videoId) { return false; }
    var button = document.querySelector(kind === 'comments' ? COMMENTS_SELECTOR : MORE_SELECTOR);
    if (!button) { return false; }
    // The panels open below the player, which has to be on screen.
    try { window.scrollTo(0, 0); } catch (e) {}
    button.click();
    if (kind === 'save') { pressSave(videoId, 12); }
    return true;
  }

  // ===========================================================================
  // Auto-generated captions, which the stream doesn't carry
  // ===========================================================================

  // The page's player fetches them with what YouTube asks for, so its own answer is read.
  // Only the latest videos' lines are kept, and the address is never logged.
  var cues = {};
  var cueOrder = [];
  var captionsBefore = null;

  // [start, end, text] in seconds, from the "json3" form. Rolling lines overlap.
  function cuesOf(text) {
    var out = [];
    (JSON.parse(text).events || []).forEach(function (event) {
      var line = (event.segs || []).map(function (seg) { return seg.utf8 || ''; }).join('').replace(/\s+/g, ' ').trim();
      if (!line) { return; }
      var start = Number(event.tStartMs || 0) / 1000;
      out.push([start, start + Number(event.dDurationMs || 0) / 1000, line]);
    });
    return out;
  }

  function keepCaptions(url, request) {
    try {
      var id = url.match(/[?&]v=([A-Za-z0-9_-]{6,20})/);
      if (!id || !/[?&]kind=asr(&|$)/.test(url) || /[?&]tlang=/.test(url) || request.status !== 200) { return; }
      var type = request.responseType;
      var list = cuesOf(type === '' || type === 'text' ? request.responseText
        : type === 'json' ? JSON.stringify(request.response) : '');
      if (!list.length) { return; }
      if (!cues[id[1]]) { cueOrder.push(id[1]); }
      cues[id[1]] = list;
      while (cueOrder.length > 3) { delete cues[cueOrder.shift()]; }
    } catch (e) { log('warn', 'captions unreadable (' + e.name + ')'); }
  }

  (function watchRequests() {
    var xhr = window.XMLHttpRequest;
    if (!xhr || !xhr.prototype || !xhr.prototype.open) { return; }
    var open = xhr.prototype.open;
    xhr.prototype.open = function (method, url) {
      var address = String(url);
      var args = Array.prototype.slice.call(arguments);
      if (address.indexOf('/api/stats/') >= 0) { args[1] = webStats(address); }
      if (address.indexOf('/api/timedtext') >= 0) {
        var request = this;
        request.addEventListener('load', function () { keepCaptions(address, request); });
      }
      return open.apply(this, args);
    };
  })();

  function autoTrackOf(data) {
    var renderer = data && data.captions && data.captions.playerCaptionsTracklistRenderer;
    var tracks = (renderer && renderer.captionTracks) || [];
    for (var i = 0; i < tracks.length; i++) {
      if (tracks[i].kind === 'asr') {
        return { language: tracks[i].languageCode || '', name: textOf(tracks[i].name) || 'Auto-generated' };
      }
    }
    return null;
  }

  // The lines as JSON, or null while they load; native asks again. The first call turns the
  // track on in the paused web player, and the player's own setting is put back afterwards.
  function autoCaptions(videoId) {
    if (videoIdNow() !== videoId) { return null; }
    var player = document.getElementById('movie_player');
    var usable = player && typeof player.getOption === 'function' && typeof player.setOption === 'function';
    if (cues[videoId]) {
      if (usable && captionsBefore && captionsBefore.id === videoId) {
        try { player.setOption('captions', 'track', captionsBefore.track); } catch (e) {}
        captionsBefore = null;
      }
      return JSON.stringify(cues[videoId]);
    }
    if (!usable) { return null; }
    try {
      if (typeof player.loadModule === 'function') { player.loadModule('captions'); }
      var track = (player.getOption('captions', 'tracklist', { includeAsr: true }) || []).filter(function (t) {
        return t.kind === 'asr';
      })[0];
      if (!track) { return null; }
      var current = player.getOption('captions', 'track') || {};
      if (!captionsBefore || captionsBefore.id !== videoId) { captionsBefore = { id: videoId, track: current }; }
      // Already on, but loaded before this script could read it: off, and on again next time.
      player.setOption('captions', 'track', current.kind === 'asr' ? {} : track);
    } catch (e) { log('warn', 'captions threw (' + e.name + ')'); }
    return null;
  }

  // ===========================================================================
  // YouTube's history: what native played, reported as the page's own player would
  // ===========================================================================

  // The latest videos' tracking addresses, so a last report still works after the page moved on.
  // Neither they nor the playback IDs are ever logged.
  var viewings = {};
  var viewingOrder = [];

  function config(key) {
    try { return window.ytcfg && typeof window.ytcfg.get === 'function' ? window.ytcfg.get(key) : null; } catch (e) { return null; }
  }

  function trackingURL(entry) {
    try {
      var url = new URL(entry.baseUrl);
      return url.protocol === 'https:' && HOST_RE.test(url.hostname) && url.pathname.indexOf('/api/stats/') === 0 ? url : null;
    } catch (e) { return null; }
  }

  // The web player may have announced this video itself, behind the loading cover. Carrying on
  // under its playback ID keeps that one viewing.
  var announcements = [];
  function announcedAs(videoId, event) {
    for (var i = announcements.length - 1; i >= 0; i--) {
      if (announcements[i].docid === videoId && announcements[i].ei === event) { return announcements[i].cpn; }
    }
    return '';
  }

  // The web player's own reports. When it leaves a video it sends a last one with the position
  // where native took over, which would undo the progress native reported, so it gets native's.
  function webStats(address) {
    try {
      var url = new URL(address, location.origin);
      var query = url.searchParams;
      var videoId = query.get('docid');
      if (url.pathname === '/api/stats/playback') {
        announcements.push({ docid: videoId, ei: query.get('ei'), cpn: query.get('cpn') || '' });
        if (announcements.length > 5) { announcements.shift(); }
      }
      var viewing = viewings[videoId];
      if (url.pathname !== '/api/stats/watchtime' || !viewing || viewing.released) { return address; }
      ['cmt', 'st', 'et'].forEach(function (key) { query.set(key, String(viewing.position)); });
      ['rate', 'muted', 'volume', 'vis', 'conn', 'blo', 'cc', 'au', 'als', 'pe'].forEach(function (key) {
        // One value per stretch, and there is one stretch now.
        if (query.has(key)) { query.set(key, query.get(key).split(',').pop()); }
      });
      log('info', 'history: kept native\'s position over the web player\'s');
      return url.href;
    } catch (e) { return address; }
  }

  function viewingOf(videoId, id) {
    var known = viewings[videoId];
    if (known && known.id === id) { return known; }
    if (videoIdNow() !== videoId) { return null; }
    var data = response('getPlayerResponse', 'ytInitialPlayerResponse', function (r) {
      return r.videoDetails.videoId;
    }, videoId);
    var tracking = (data && data.playbackTracking) || {};
    var playback = trackingURL(tracking.videostatsPlaybackUrl);
    var watchtime = trackingURL(tracking.videostatsWatchtimeUrl);
    if (!playback || !watchtime) { return null; }
    var own = announcedAs(videoId, playback.searchParams.get('ei'));
    var client = data.playerConfig && data.playerConfig.vssClientConfig;
    if (!known) { viewingOrder.push(videoId); }
    viewings[videoId] = { id: id, cpn: own || id, announced: !!own, unsent: [], position: 0, released: false, playback: playback,
      watchtime: watchtime, post: !!(client && client.vssUsePostRequest) };
    while (viewingOrder.length > 3) { delete viewings[viewingOrder.shift()]; }
    return viewings[videoId];
  }

  function sendStats(viewing, kind, values) {
    var url = new URL(viewing[kind].href);
    var common = { ver: 2, cpn: viewing.cpn, el: 'detailpage', c: config('INNERTUBE_CLIENT_NAME'),
      cver: config('INNERTUBE_CLIENT_VERSION') };
    [common, values].forEach(function (set) {
      Object.keys(set).forEach(function (key) {
        if (set[key] !== null && set[key] !== undefined) { url.searchParams.set(key, String(set[key])); }
      });
    });
    // Which of the signed-in accounts or channels is watching.
    var headers = {};
    [['X-Goog-AuthUser', 'SESSION_INDEX'], ['X-Goog-PageId', 'DELEGATED_SESSION_ID'],
      ['X-Goog-Visitor-Id', 'VISITOR_DATA']].forEach(function (pair) {
      var value = config(pair[1]);
      if (value !== null && value !== undefined && value !== '') { headers[pair[0]] = String(value); }
    });
    return window.fetch(location.origin + url.pathname + url.search, {
      method: viewing.post ? 'POST' : 'GET', headers: headers, credentials: 'include', keepalive: true, cache: 'no-store'
    }).then(function (answer) {
      log(answer.ok ? 'info' : 'warn', 'history: ' + kind + ' http=' + answer.status);
      return answer.ok;
    }, function (e) {
      log('warn', 'history: ' + kind + ' failed (' + ((e && e.name) || 'error') + ')');
      return false;
    });
  }

  function sendWatched(viewing, details, retries) {
    var list = viewing.unsent;
    if (!list.length) { return; }
    viewing.unsent = [];
    function column(index) {
      return list.map(function (stretch) { return String(Number(stretch[index].toFixed(3))); }).join(',');
    }
    var position = list[list.length - 1][1];
    var values = { cmt: position, st: column(0), et: column(1), rt: details.elapsed, state: details.state,
      rate: list.some(function (stretch) { return stretch[2] !== 1; }) ? column(2) : null,
      final: details.final ? 1 : null };
    sendStats(viewing, 'watchtime', values).then(function (ok) {
      if (ok) { return; }
      // Joined to the next report; the last one is tried once more.
      viewing.unsent = list.concat(viewing.unsent);
      if (details.final && retries > 0) {
        setTimeout(function () { sendWatched(viewing, details, retries - 1); }, 5000);
      }
    });
  }

  // `details`: {id, state, final, elapsed, stretches: [[start, end, rate]]}. False if the page
  // has nothing about this video yet; native then keeps the stretches and asks again.
  function report(videoId, details) {
    try {
      var viewing = viewingOf(videoId, details.id);
      if (!viewing) { return false; }
      viewing.unsent = viewing.unsent.concat(details.stretches);
      viewing.position = details.stretches[details.stretches.length - 1][1];
      if (viewing.announced) { sendWatched(viewing, details, 1); return true; }
      viewing.announced = true;
      sendStats(viewing, 'playback', { cmt: details.stretches[0][0], rt: 0 }).then(function (ok) {
        viewing.announced = ok;
        sendWatched(viewing, details, 1);
      });
      return true;
    } catch (e) {
      log('warn', 'history threw (' + e.name + ')');
      return false;
    }
  }

  // JSON for native, or null if the page is not on this video.
  function details(videoId) {
    if (videoIdNow() !== videoId) { return null; }
    try {
      var next = response('getWatchNextResponse', 'ytInitialData', function (r) {
        return r.currentVideoEndpoint.watchEndpoint.videoId;
      }, videoId);
      var data = response('getPlayerResponse', 'ytInitialPlayerResponse', function (r) {
        return r.videoDetails.videoId;
      }, videoId);
      return JSON.stringify({
        videoId: videoId,
        chapters: next ? chaptersOf(next) : [],
        storyboard: storyboardOf(data),
        upNext: next ? upNextOf(next, videoId) : null,
        likeState: likeState(),
        counts: counts(),
        autoCaption: autoTrackOf(data)
      });
    } catch (e) {
      log('warn', 'details threw (' + e + ')');
      return null;
    }
  }

  window.__onlyuNativePlayer = {
    version: VERSION,
    details: details,
    report: report,
    currentLike: currentLike,
    rate: rate,
    openPanel: openPanel,
    setState: setState,
    isActive: function () { return state === 'active'; },
    followRect: followRect,
    fullscreen: fullscreen,
    snapshot: snapshot,
    autoCaptions: autoCaptions,
    handover: handover,
    restore: restore,
    control: control,
    menu: menu,
    fillScreen: fillScreen,
    keepPage: keepPage,
    ensureButton: ensureButton,
    tap: tap,
    reportRect: reportRect
  };

  var page = window.__onlyuPage;
  if (page && typeof page.every === 'function') { page.every(ensureButton, ENSURE_MS); } else { setInterval(ensureButton, ENSURE_MS); }
  document.addEventListener('playing', ensureButton, true);
  document.addEventListener('yt-navigate-finish', ensureButton, true);
  window.addEventListener('resize', reportRect, true);
  ensureButton();
})();
