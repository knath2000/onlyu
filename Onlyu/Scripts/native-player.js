// Onlyu — native-player.js
// Injection: document end, top frame. Active on the watch web view only.
// Spec: docs/USERSCRIPTS.md §11. Native side: App/NativePlayer.swift.
//
// The page half of the optional native player: the "native player" button in the video's top
// row, and the hand-over of the current video to Apple's player and back. The web player stays
// the default, and nothing is requested from YouTube until the button is tapped.
(function () {
  'use strict';

  var VERSION = '0.1.0';
  var SCRIPT = 'native-player';
  var BUTTON_ATTR = 'data-onlyu-native-button';
  var LAYER_SELECTOR = '[data-onlyu-top-controls="1"]';
  var STYLE_ID = 'onlyu-native-player-style';
  var REPORT_MS = 500;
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

  // 'idle' (web player), 'loading' (stream requested) or 'active' (Apple's player shows).
  var state = 'idle';
  var reportTimer = null;
  var lastRect = '';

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
    return !!video && video.duration === Infinity;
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
      'html.onlyu-miniplayer [' + BUTTON_ATTR + '="1"] { display: none !important; }'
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
    var data = playerData() || {};
    var video = mainVideo();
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

  function reportRect() {
    if (state !== 'active') { return; }
    var rect = playerRect();
    if (!rect) { return; }
    var key = [rect.x, rect.y, rect.width, rect.height, rect.viewportWidth].join(',');
    if (key === lastRect) { return; }
    lastRect = key;
    post(message('rect'));
  }

  function setState(next) {
    state = next === 'loading' || next === 'active' ? next : 'idle';
    if (reportTimer !== null) { clearInterval(reportTimer); reportTimer = null; }
    lastRect = '';
    if (state === 'active') {
      reportRect();
      reportTimer = setInterval(reportRect, REPORT_MS);
    }
    ensureButton();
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

  function restore(videoId, time, playing, rate) {
    setState('idle');
    var video = mainVideo();
    var bg = window.__onlyuBg;
    if (!video || !bg || videoIdNow() !== videoId) { return false; }
    if (isFinite(time) && time >= 0) { seek(time); }
    if (isFinite(rate) && rate > 0) { try { video.playbackRate = rate; } catch (e) {} }
    if (playing && typeof bg.remotePlay === 'function') { bg.remotePlay(); }
    return true;
  }

  window.__onlyuNativePlayer = {
    version: VERSION,
    setState: setState,
    handover: handover,
    restore: restore,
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
