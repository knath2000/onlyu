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
// v0.2.0 (app v0.9.1):
//   - The swipe must start on the video itself (not the comments/description below it): the
//     native pan no longer starts the card from anywhere on the watch page.
//   - Top-left chevron-down control inside the player: tapping it enters the miniplayer, same
//     as the swipe. It is placed in the player's top control row and shifted clear of
//     YouTube's autoplay toggle; an overlay fallback puts it top-left when no row exists.
//   - On the mobile web player `setMinimized` is absent, so YouTube renders no
//     `ytp-miniplayer-ui`; the card therefore carries its own app-style controls: large round
//     pause/play and close buttons over the video (as in the YouTube app) and tap-to-expand.
//     Playback state is tracked so the button glyph flips.
// v0.4.1 (app v0.9.4):
//   - The chevron joins Onlyu's top-controls PORTAL (`[data-onlyu-top-controls]`, installed
//     by fullscreen.js v0.2.6 as the last child of `.player-controls-content` inside
//     `#player-control-overlay`). The real autoplay / CC / settings buttons are moved into
//     the same portal, over the top of the video and above YouTube's touch surface
//     (`div.player-controls-background`), so a press on any of them is a control tap and
//     never reaches the video. The portal lookup accepts it under the player container too
//     (the overlay is not always a descendant of #movie_player).
// v0.4.0 (app v0.9.3):
//   - The chevron joins Onlyu's shared top-controls layer (`[data-onlyu-top-controls]`,
//     installed by fullscreen.js v0.2.5 at document start). That layer pins the real
//     autoplay, CC, settings and PiP controls over the top of the video, above the player
//     overlays, so a press on any of them is a control tap and never reaches the video.
//   - Chevron activation: click (normal), plus touchend when WebKit withholds the
//     synthetic click after a swallowed press. A drag past 16 px is not a tap.
(function () {
  'use strict';

  var VERSION = '0.4.1';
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
  // Onlyu's own in-player controls.
  var CHEVRON_ATTR = 'data-onlyu-miniplayer-chevron';
  var CARD_CONTROLS_CLASS = 'onlyu-miniplayer-controls';
  var CARD_TOUCH_CLASS = 'onlyu-miniplayer-tap';

  var state = {
    active: false,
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
      // App-style card controls (used when YouTube's own ytp-miniplayer-ui is absent).
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' {',
      '  position: absolute; inset: 0; z-index: 8; pointer-events: none;',
      '}',
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' button {',
      '  position: absolute; top: 6px; width: 40px; height: 40px; border-radius: 50%;',
      '  border: 0; padding: 0; cursor: pointer; pointer-events: auto; color: #fff;',
      '  background: rgba(0, 0, 0, 0.55); display: flex; align-items: center;',
      '  justify-content: center; -webkit-tap-highlight-color: transparent;',
      '}',
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' button.onlyu-mini-pause { left: 6px; }',
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' button.onlyu-mini-close { right: 6px; }',
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' svg { width: 22px; height: 22px; display: block; pointer-events: none; }',
      // Tap anywhere else on the card to expand.
      'html.' + HTML_CLASS + ' .' + CARD_TOUCH_CLASS + ' { position: absolute; inset: 0; z-index: 7; }',
      // Keep YouTube's own player overlays out of the card while it is active.
      'html.' + HTML_CLASS + ' #movie_player .ytp-chrome-top,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-chrome-bottom,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-gradient-top,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-gradient-bottom,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-progress-bar-container,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-pause-overlay,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-title,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-chapter-container {',
      '  display: none !important;',
      '}',
      // The in-player chevron button (enter the miniplayer from the top-left of the video).
      '.onlyu-miniplayer-chevron {',
      '  display: inline-flex !important; align-items: center !important; justify-content: center !important;',
      '  width: 40px !important; height: 40px !important; min-width: 40px !important; padding: 0 !important;',
      '  margin: 0 3px !important; background: rgba(0, 0, 0, 0.38) !important; border: 0 !important;',
      '  border-radius: 50% !important;',
      '  color: #fff !important; vertical-align: middle !important; position: relative !important;',
      '  flex: 0 0 auto !important; box-sizing: border-box !important; cursor: pointer !important;',
      '  -webkit-tap-highlight-color: transparent !important; z-index: 2147483100 !important;',
      '  pointer-events: auto !important; touch-action: manipulation !important;',
      '}',
      '.onlyu-miniplayer-chevron svg { width: 24px !important; height: 24px !important; display: block !important;',
      '  pointer-events: none !important; }',
      '.onlyu-miniplayer-chevron.onlyu-miniplayer-chevron-overlay {',
      '  position: absolute !important; top: 8px !important; left: 8px !important; right: auto !important;',
      '  z-index: 2147483100 !important; background: rgba(0, 0, 0, 0.38) !important;',
      '  border-radius: 50% !important; margin: 0 !important; pointer-events: auto !important;',
      '}',
      // Inside Onlyu's top-controls portal the portal owns the position (inline left/top).
      'html.onlyu-controls [data-onlyu-top-controls="1"] .onlyu-miniplayer-chevron {',
      '  position: absolute !important; margin: 0 !important; background: rgba(0, 0, 0, 0.38) !important;',
      '  z-index: 2 !important; pointer-events: auto !important;',
      '}',
      '.onlyu-miniplayer-chevron[aria-pressed="true"] { opacity: 0.85 !important; }',
      'html.' + HTML_CLASS + ' .onlyu-miniplayer-chevron,',
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' {',
      '  display: none !important;',
      '}',
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  // ===========================================================================
  // In-player chevron (top-left of the video) — enter the miniplayer with a tap
  // ===========================================================================

  function createChevronIcon() {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('aria-hidden', 'true');
    var path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M5 8.5l7 7 7-7');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', '#fff');
    path.setAttribute('stroke-width', '2.4');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    return svg;
  }

  function chevronButton(player) {
    return document.querySelector('[' + CHEVRON_ATTR + '="1"]');
  }

  // Swallow the whole press on the chevron: YouTube's player listens for taps on the video
  // surface (showing the scrub bar / play-skip controls) and treats anything that bubbles up
  // from a control inside the player as a video tap. Capture-phase handlers stop the press
  // from reaching the player; the click handler itself does the work.
  function swallowChevronPress(event) {
    event.stopPropagation();
    if (event.type !== 'pointerdown' && event.type !== 'touchstart') { return; }
    // No preventDefault: the click must still be synthesised.
  }

  var lastChevronActivation = 0;
  var chevronTouchStart = null;

  function activateChevron(how) {
    var now = Date.now();
    if (now - lastChevronActivation < 350) { return; } // click + touchend for one tap
    lastChevronActivation = now;
    if (state.active) { return; }
    log('info', 'chevron tapped (' + how + ')');
    var answer = enterTouch();
    log('info', 'chevron → miniplayer' + (answer && answer.ok ? '' : ' failed (' + String(answer && answer.reason || 'unknown') + ')'));
  }

  function onChevronClick(event) {
    event.stopPropagation();
    event.preventDefault();
    var target = event.currentTarget;
    if (target && typeof target.blur === 'function') { try { target.blur(); } catch (e) {} }
    activateChevron('click');
  }

  // WebKit sometimes withholds the synthetic click after a press whose events were
  // swallowed in capture phase; a tap (touchend) on the button then activates directly.
  // Small movement tolerance so a scroll gesture starting on the button is not a tap.
  function onChevronTouchStart(event) {
    var touch = event && event.touches && event.touches[0];
    if (!touch) { chevronTouchStart = null; return; }
    chevronTouchStart = { x: touch.clientX, y: touch.clientY, at: Date.now() };
  }

  function onChevronTouchEnd(event) {
    var start = chevronTouchStart;
    chevronTouchStart = null;
    var touch = event && event.changedTouches && event.changedTouches[0];
    if (!start || !touch) { return; }
    if (Date.now() - start.at > 800) { return; }
    var dx = Math.abs(touch.clientX - start.x);
    var dy = Math.abs(touch.clientY - start.y);
    if (dx > 16 || dy > 16) { return; }
    activateChevron('touchend');
  }

  function createChevron(overlay) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'onlyu-miniplayer-chevron' + (overlay ? ' onlyu-miniplayer-chevron-overlay' : '');
    button.setAttribute(CHEVRON_ATTR, '1');
    button.setAttribute('aria-label', 'Minimize player');
    button.setAttribute('title', 'Minimize player');
    button.setAttribute('aria-pressed', 'false');
    button.appendChild(createChevronIcon());
    var pressEvents = ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup'];
    for (var i = 0; i < pressEvents.length; i++) {
      button.addEventListener(pressEvents[i], swallowChevronPress, true);
    }
    button.addEventListener('touchstart', onChevronTouchStart, true);
    button.addEventListener('touchend', onChevronTouchEnd, true);
    button.addEventListener('click', onChevronClick, true);
    return button;
  }

  // Shift an overlapping control along X using the independent `translate` property (the same
  // trick fullscreen.js uses for the PiP button; the X translates add up without fighting).
  var shiftMemo = typeof WeakMap === 'function' ? new WeakMap() : null;
  function shiftControl(el, dx) {
    if (!el || dx <= 0) { return false; }
    try {
      var entry = shiftMemo ? shiftMemo.get(el) : null;
      if (!entry) {
        entry = { x: 0 };
        if (shiftMemo) { shiftMemo.set(el, entry); }
      }
      entry.x += dx;
      if (el.style && typeof el.style.setProperty === 'function') {
        var existing = el.style.getPropertyValue ? el.style.getPropertyValue('translate') : '';
        // Keep any vertical part (none today) and only adjust the horizontal one.
        el.style.setProperty('translate', entry.x + 'px 0', 'important');
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function chevronRect(el) {
    try {
      var rect = el.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) { return rect; }
    } catch (e) { /* ignore */ }
    return null;
  }

  function isOnlyuOwned(el) {
    if (!el) { return false; }
    try {
      if (el.getAttribute && (el.getAttribute('data-onlyu-pip-button') === '1' || el.getAttribute(CHEVRON_ATTR) === '1')) { return true; }
      var cls = String((el.getAttribute && el.getAttribute('class')) || el.className || '');
      if (/\bonlyu-pip-button\b|\bonlyu-miniplayer-chevron\b|\bonlyu-miniplayer-controls\b|\bonlyu-miniplayer-tap\b|\bonlyu-mini-pause\b|\bonlyu-mini-close\b/.test(cls)) { return true; }
      if (el.closest && el.closest('[data-onlyu-pip-button="1"], [data-onlyu-miniplayer-chevron="1"], .onlyu-miniplayer-controls')) { return true; }
    } catch (e) {}
    return false;
  }

  // Hollow a spot at the top-left of the player for the chevron: any visible control sharing
  // its row and overlapping it is shifted right by the overlap + a gap.
  function layoutChevron(button) {
    if (!button) { return; }
    var rect = chevronRect(button);
    if (!rect) { return; }
    var player = getMainPlayer();
    if (!player) { return; }
    var scope = player;
    var all;
    try { all = scope.querySelectorAll('button, [role="button"], [class*="autonav"], [class*="autoplay"], yt-button-shape, label'); } catch (e) { all = []; }
    var candidates = [];
    var gap = 8;
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!el || el === button || button.contains && button.contains(el) || (el.contains && el.contains(button))) { continue; }
      // Onlyu's own controls (the PiP button, the card controls) are not YouTube controls.
      if (isOnlyuOwned(el)) { continue; }
      var tag = String(el.tagName || '').toUpperCase();
      if (tag === 'VIDEO' || tag === 'CANVAS' || tag === 'IMG') { continue; }
      if (!isVisible(el)) { continue; }
      var r = chevronRect(el);
      if (!r || r.width > 160 || r.height > 90) { continue; }
      if (!(r.bottom > rect.top && r.top < rect.bottom)) { continue; }
      if (r.right <= rect.right + gap) { continue; } // only controls at or left of us would collide
      if (r.left >= rect.right + gap - 0.5) { continue; } // already clear
      candidates.push({ el: el, rect: r });
    }
    var outer = candidates.filter(function (c) {
      for (var k = 0; k < candidates.length; k++) {
        if (candidates[k].el !== c.el && candidates[k].el.contains && candidates[k].el.contains(c.el)) { return false; }
      }
      return true;
    });
    outer.sort(function (a, b) { return a.rect.left - b.rect.left; });
    for (var m = 0; m < outer.length; m++) {
      var c = outer[m];
      var currentLeft = c.rect.left + (shiftMemo && shiftMemo.get(c.el) ? shiftMemo.get(c.el).x : 0);
      var overlap = rect.right + gap - currentLeft;
      if (overlap <= 0.5) { continue; }
      shiftControl(c.el, overlap);
    }
  }

  function removeChevron() {
    var existing = document.querySelectorAll('[' + CHEVRON_ATTR + '="1"]');
    for (var i = 0; i < existing.length; i++) {
      try { existing[i].parentNode.removeChild(existing[i]); } catch (e) { /* ignore */ }
    }
  }

  function ensureChevron() {
    if (state.active) {
      removeChevron();
      return;
    }
    if (!onWatchPage()) {
      removeChevron();
      return;
    }
    var player = getMainPlayer();
    if (!player) { return; }
    ensureStyle();

    var button = chevronButton(player);
    var layer = topLayer(player);
    if (layer) {
      // Onlyu's top-controls portal (fullscreen.js): autoplay / CC / settings are moved into
      // it and the chevron is one of its children, positioned over the top-left of the
      // video by fullscreen.js. Append it once, then nudge the portal to place it.
      if (!button) {
        button = createChevron(false);
        button.className = 'onlyu-miniplayer-chevron';
        try { layer.appendChild(button); } catch (e) {}
      } else if (button.parentNode !== layer) {
        try { layer.appendChild(button); button.className = 'onlyu-miniplayer-chevron'; } catch (e) {}
      }
      reportChevron(button, 'portal');
      var top = window.__onlyuTopControls;
      if (top && typeof top.place === 'function') {
        try { top.place(); } catch (e) {}
        schedule(function () { try { top.place(); } catch (e) {} }, 80);
      }
      return;
    }
    var anchor = findTopLeftAnchor(player);
    if (!button) {
      button = createChevron(!anchor);
      if (anchor && anchor.parentNode && typeof anchor.parentNode.insertBefore === 'function') {
        try {
          anchor.parentNode.insertBefore(button, anchor);
        } catch (e) {
          button.className += ' onlyu-miniplayer-chevron-overlay';
          player.appendChild(button);
        }
      } else if (anchor && anchor.parentNode) {
        // Fixture / exotic DOM without insertBefore: append to the row, which is still in the
        // top row rather than the player root.
        button.className += ' onlyu-miniplayer-chevron-overlay';
        anchor.parentNode.appendChild(button);
      } else {
        button.className += ' onlyu-miniplayer-chevron-overlay';
        try { player.appendChild(button); } catch (e) { return; }
      }
    }
    try { layoutChevron(button); } catch (e) { /* ignore */ }
    schedule(function () { try { layoutChevron(button); } catch (e) { /* ignore */ } }, 250);
    reportChevron(button, 'row');
  }

  // Onlyu's top-controls portal, if fullscreen.js has installed it. It lives in the player's
  // overlay (`.player-controls-content` → `#player-container-id`), which is not always a
  // descendant of #movie_player, so accept it under the player container as well.
  function topLayer(player) {
    try {
      var layer = document.querySelector('[data-onlyu-top-controls="1"]');
      if (!layer) { return null; }
      var container = playerContainer();
      if (player && player.contains && player.contains(layer)) { return layer; }
      if (container && container.contains && container.contains(layer)) { return layer; }
      if (layer.closest && layer.closest('#player-control-overlay')) { return layer; }
    } catch (e) {}
    return null;
  }

  // Diagnostics: where the chevron ended up and whether a press there reaches it.
  function reportChevron(button, where) {
    try {
      if (!button || !button.getBoundingClientRect) { return; }
      var r = button.getBoundingClientRect();
      if (!r || !r.width || !r.height) { return; }
      if (window.__onlyuTopControls && typeof window.__onlyuTopControls.hitTest === 'function') { return; } // fullscreen.js already does the hit test
      log('debug', 'chevron placed (' + where + ') rect=' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
    } catch (e) {}
  }

  // The first control in the player's top bar. YouTube's mobile watch page draws its top
  // controls (autoplay toggle, CC, gear) as custom elements in a row; the chevron goes before
  // the first of them, so the row reflows and nothing sits on top of anything else.
  function findTopLeftAnchor(player) {
    var scope = player;
    var all;
    try { all = scope.querySelectorAll('button, [role="button"], [class*="autonav"], [class*="autoplay"], yt-button-shape, label'); } catch (e) { all = []; }
    var best = null;
    var pr = playerRect(player);
    if (!pr) { return null; }
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!el || el.hasAttribute && el.hasAttribute(CHEVRON_ATTR)) { continue; }
      if (el.closest && el.closest('[' + CHEVRON_ATTR + '="1"], .onlyu-miniplayer-controls')) { continue; }
      if (!isVisible(el)) { continue; }
      var r = chevronRect(el);
      if (!r || r.width > 160 || r.height > 90) { continue; }
      // Top band of the player only (top ~40% of the video), and anything that is left of centre.
      if (r.top > pr.top + Math.min(pr.height * 0.4, 120)) { continue; }
      if (r.left > pr.left + pr.width * 0.45) { continue; }
      if (!best || r.left < best.rect.left) { best = { el: el, rect: r }; }
    }
    return best ? best.el : null;
  }

  // ===========================================================================
  // In-card controls (app style: big round play/pause and close over the video)
  // ===========================================================================

  function createPlayIcon(playing) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '22');
    svg.setAttribute('height', '22');
    svg.setAttribute('aria-hidden', 'true');
    if (playing) {
      var a = document.createElementNS(ns, 'rect');
      a.setAttribute('x', '6.5'); a.setAttribute('y', '5'); a.setAttribute('width', '3.6'); a.setAttribute('height', '14');
      a.setAttribute('rx', '1'); a.setAttribute('fill', '#fff');
      var b = document.createElementNS(ns, 'rect');
      b.setAttribute('x', '13.9'); b.setAttribute('y', '5'); b.setAttribute('width', '3.6'); b.setAttribute('height', '14');
      b.setAttribute('rx', '1'); b.setAttribute('fill', '#fff');
      svg.appendChild(a); svg.appendChild(b);
    } else {
      var tri = document.createElementNS(ns, 'path');
      tri.setAttribute('d', 'M8 5.2v13.6L19 12z');
      tri.setAttribute('fill', '#fff');
      svg.appendChild(tri);
    }
    return svg;
  }

  function createCloseIcon() {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '22');
    svg.setAttribute('height', '22');
    svg.setAttribute('aria-hidden', 'true');
    var path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M6.5 6.5l11 11M17.5 6.5l-11 11');
    path.setAttribute('stroke', '#fff');
    path.setAttribute('stroke-width', '2.2');
    path.setAttribute('stroke-linecap', 'round');
    svg.appendChild(path);
    return svg;
  }

  function cardPlaying() {
    var video = getMainVideo(getMainPlayer());
    return !!(video && !video.paused && !video.ended);
  }

  function toggleCardPlayback(event) {
    if (event) { event.stopPropagation(); event.preventDefault(); }
    var player = getMainPlayer();
    var video = getMainVideo(player);
    if (!video && !player) { return; }
    if (cardPlaying()) {
      try { if (player && typeof player.pauseVideo === 'function') { player.pauseVideo(); } } catch (e) {}
      try { if (video && video.pause) { video.pause(); } } catch (e) {}
    } else {
      try { if (player && typeof player.playVideo === 'function') { player.playVideo(); } } catch (e) {}
      try { if (video && video.play) { video.play(); } } catch (e) {}
    }
    schedule(function () { updateCardControls(); }, 80);
    schedule(function () { updateCardControls(); }, 400);
  }

  // Last rendered glyph state: 'true' = showing the pause icon (video playing), 'false' = play icon.
  var pauseGlyphState = null;

  function updateCardControls() {
    var wrap = document.querySelector('.' + CARD_CONTROLS_CLASS);
    if (!wrap) { return; }
    var button = wrap.querySelector('button.onlyu-mini-pause');
    if (!button) { return; }
    var playing = cardPlaying();
    var want = playing ? 'true' : 'false';
    // data-playing tracks the last rendered glyph: 'true' means the pause glyph is showing.
    if (pauseGlyphState === want) { return; }
    pauseGlyphState = want;
    button.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    button.setAttribute('title', playing ? 'Pause' : 'Play');
    try {
      while (button.firstChild) { button.removeChild(button.firstChild); }
      button.appendChild(createPlayIcon(playing));
    } catch (e) { /* ignore */ }
  }

  function removeCardControls() {
    var existing = document.querySelectorAll('.' + CARD_CONTROLS_CLASS + ', .' + CARD_TOUCH_CLASS);
    for (var i = 0; i < existing.length; i++) {
      try { existing[i].parentNode.removeChild(existing[i]); } catch (e) { /* ignore */ }
    }
  }

  // Only used when YouTube renders no `ytp-miniplayer-ui` (the mobile web player has no
  // `setMinimized`, so that is the case today). The card keeps app-style controls: pause/play
  // and close over the video, tap anywhere else to expand.
  function ensureCardControls(player) {
    if (!state.active || !player || !document.documentElement.classList.contains(HTML_CLASS)) { return; }
    if (player.querySelector(MINI_UI_SELECTOR)) {
      removeCardControls();
      return;
    }
    if (player.querySelector('.' + CARD_CONTROLS_CLASS)) {
      updateCardControls();
      return;
    }
    try {
      var touch = document.createElement('div');
      touch.className = CARD_TOUCH_CLASS;
      touch.setAttribute('aria-hidden', 'true');
      touch.addEventListener('click', function (event) {
        event.stopPropagation();
        expand('card-tap');
      }, true);
      player.appendChild(touch);

      var wrap = document.createElement('div');
      wrap.className = CARD_CONTROLS_CLASS;
      var pause = document.createElement('button');
      pause.type = 'button';
      pause.className = 'onlyu-mini-pause';
      pause.setAttribute('aria-label', 'Pause');
      pause.appendChild(createPlayIcon(true));
      pauseGlyphState = 'true';
      pause.addEventListener('click', toggleCardPlayback, true);
      var close = document.createElement('button');
      close.type = 'button';
      close.className = 'onlyu-mini-close';
      close.setAttribute('aria-label', 'Close');
      close.appendChild(createCloseIcon());
      close.addEventListener('click', function (event) {
        event.stopPropagation();
        event.preventDefault();
        closeMiniplayer('card-close');
      }, true);
      wrap.appendChild(pause);
      wrap.appendChild(close);
      // Also keep the card's play/pause glyph in sync with taps on the video itself.
      var video = getMainVideo(player);
      if (video && !player.__onlyuMiniVideoBound) {
        player.__onlyuMiniVideoBound = true;
        var sync = function () { if (state.active) { schedule(updateCardControls, 60); } };
        try {
          video.addEventListener('play', sync);
          video.addEventListener('pause', sync);
          video.addEventListener('ended', sync);
        } catch (e) { /* ignore */ }
      }
      player.appendChild(wrap);
      updateCardControls();
    } catch (e) { /* ignore */ }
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
   * Enter the miniplayer. Used by the in-player chevron button and by native diagnostics.
   * The chevron lives inside the player by construction, so there is no position test — only
   * the player existing and playing.
   */
  function enterTouch() {
    if (state.active) { return { ok: false, reason: 'already-active' }; }
    var player = getMainPlayer();
    var video = getMainVideo(player);
    if (!player) { return { ok: false, reason: 'no-player' }; }
    if (!isPlaying(player, video)) { return { ok: false, reason: 'not-playing' }; }
    state.active = true;
    state.videoId = currentVideoId();
    state.watchHref = currentSearch();
    ensureStyle();
    removeChevron();
    document.documentElement.classList.add(HTML_CLASS);
    var minimized = setMinimized(player, true);
    setActiveMiniplayer(player, true);
    schedule(function () { ensureCardControls(player); }, 16);
    schedule(function () { ensureCardControls(getMainPlayer()); }, 120);
    bindPlayerControls(player);
    post({ type: 'miniplayer', state: 'active' });
    log('info', 'entered miniplayer' + (minimized ? '' : ' (setMinimized unavailable)') +
      ' video=' + String(state.videoId || '-'));
    return { ok: true, videoId: state.videoId };
  }

  /** Public entry point for non-gesture callers (diagnostics, tests). */
  function enter() {
    return enterTouch();
  }

  function exit(options) {
    var focus = !!(options && options.focus);
    var player = getMainPlayer();
    var wasActive = state.active;
    state.active = false;
    state.enterTimer = null;
    if (state.kickTimer) { clearTimeout(state.kickTimer); state.kickTimer = null; }
    try { document.documentElement.classList.remove(HTML_CLASS); } catch (e) { /* ignore */ }
    removeCardControls();
    try { document.body.style.overflow = ''; } catch (e) { /* ignore */ }
    if (player) {
      setMinimized(player, false);
      setActiveMiniplayer(player, false);
    }
    if (wasActive) {
      post({ type: 'miniplayer', state: 'closed' });
      log('info', 'closed miniplayer video=' + String(state.videoId || '-'));
      schedule(ensureChevron, 60);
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
              removeCardControls();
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
    if (!state.active) {
      schedule(ensureChevron, 60);
      return;
    }
    if (onWatchPage() && previous) {
      // The user opened another watch page: the card no longer makes sense there, restore it.
      exit({ focus: true });
      schedule(ensureChevron, 60);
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
    ensureCardControls(player);
    updateCardControls();
  }

  var lastChevronPass = 0;

  function installObservers() {
    try {
      document.addEventListener('yt-navigate-finish', function () {
        checkNavigation();
        ensureChevron();
      }, true);
      document.addEventListener('yt-navigate-start', function () {
        if (state.active) { schedule(checkNavigation, 0); }
        schedule(ensureChevron, 200);
      }, true);
      window.addEventListener('popstate', function () {
        schedule(checkNavigation, 0);
        schedule(ensureChevron, 200);
      }, true);
    } catch (e) { /* ignore */ }
    try {
      var observer = new MutationObserver(function () {
        if (state.active) {
          if (!document.getElementById(PLAYER_CONTAINER_ID)) {
            exit();
            return;
          }
          applyCard();
          return;
        }
        // Watch pages: put the chevron back after YouTube re-renders the player (new video,
        // controls redrawn, SPA navigation). Debounced so scrolling playback is not disturbed.
        var now = Date.now();
        if (now - lastChevronPass < 600) { return; }
        lastChevronPass = now;
        schedule(ensureChevron, 250);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }
    // A slow sweep catches layout writes (inline styles, class changes) the observer misses.
    try {
      setInterval(function () {
        if (!state.active) {
          ensureChevron();
          return;
        }
        checkNavigation();
        applyCard();
        updateCardControls();
      }, 700);
    } catch (e) { /* ignore */ }
  }

  // ===========================================================================
  // Public API
  // ===========================================================================

  window.__onlyuMini = {
    version: VERSION,
    enter: enter,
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
    ensureChevron();
  } catch (e) {
    log('warn', 'miniplayer setup failed: ' + e);
  }

  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
})();
