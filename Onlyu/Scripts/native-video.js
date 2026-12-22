// Onlyu — native-video.js (Phase 0 spike: native AVPlayer video overlay)
// Injection: document end, top frame (watch web view only).
//
// Page-side half of the hybrid native player spike (Approach A):
//   - reports the watch player's rect to native so the AVPlayerLayer can sit behind
//     the transparent watch WKWebView in the exact spot of YouTube's <video>;
//   - enters/exits "native video mode": hides the web <video> pixels, makes the player
//     containers transparent, pauses + mutes the web video, and exposes a flag
//     (`window.__onlyuNativeVideoActive`) that makes native-audio.js's background handoff
//     stand down while the native player owns playback;
//   - restores the web video (time/mute/paused state) on exit/fallback.
//
// Fail-soft: it must never break YouTube's page. If anything throws, the CSS class is
// removed and the web player remains in control.
(function () {
  'use strict';

  var VERSION = '0.1.0-spike';
  var SCRIPT = 'native-video';
  var CLASS_NAME = 'onlyu-native-video';
  var STYLE_ID = 'onlyu-native-video-style';

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }
  function info(message) { log('info', 'nvideo: ' + message); }
  function warn(message) { log('warn', 'nvideo: ' + message); }

  if (window.__onlyuNativeVideo) { return; }

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }
  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }
  var isWatchSurface = false;
  try {
    isWatchSurface = window.__onlyuRole
      ? String(window.__onlyuRole) === 'watch'
      : /^\/(watch|shorts)\b/.test(String(location.pathname || ''));
  } catch (e) { isWatchSurface = false; }

  if (!onYouTubeHost() || !isTopFrame || !isWatchSurface) {
    window.__onlyuNativeVideo = {
      version: VERSION,
      spike: true,
      passive: true,
      active: function () { return false; },
      context: function () { return { passive: true }; }
    };
    post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
    return;
  }

  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });

  var state = {
    overlayActive: false,
    saved: null,
    timer: null,
    lastRectKey: '',
    resizeObserver: null,
    lastOverlayLogAt: 0,
    probeSeq: 0
  };

  function currentVideo() {
    try {
      return document.querySelector('video.html5-main-video') || document.querySelector('video');
    } catch (e) { return null; }
  }

  function videoIdFromLocation() {
    try {
      var url = new URL(location.href);
      if (url.pathname === '/shorts' || url.pathname.indexOf('/shorts/') === 0) {
        var parts = url.pathname.split('/').filter(Boolean);
        return parts[1] || '';
      }
      return url.searchParams.get('v') || '';
    } catch (e) { return ''; }
  }

  function ytcfgGet(key) {
    try {
      if (window.ytcfg) {
        if (typeof window.ytcfg.get === 'function') {
          var value = window.ytcfg.get(key);
          if (value !== undefined && value !== null) { return value; }
        }
        if (window.ytcfg.data_ && window.ytcfg.data_[key] !== undefined) { return window.ytcfg.data_[key]; }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function rectPayload() {
    var video = currentVideo();
    var el = video;
    if (!el) {
      try { el = document.querySelector('#movie_player'); } catch (e) { el = null; }
    }
    if (!el || typeof el.getBoundingClientRect !== 'function') {
      return {
        found: false,
        videoId: videoIdFromLocation(),
        viewport: { width: Number(window.innerWidth) || 0, height: Number(window.innerHeight) || 0 },
        dpr: Number(window.devicePixelRatio) || 1
      };
    }
    var rect = el.getBoundingClientRect();
    return {
      found: true,
      videoId: videoIdFromLocation(),
      x: Number(rect.left) || 0,
      y: Number(rect.top) || 0,
      width: Number(rect.width) || 0,
      height: Number(rect.height) || 0,
      viewport: { width: Number(window.innerWidth) || 0, height: Number(window.innerHeight) || 0 },
      dpr: Number(window.devicePixelRatio) || 1
    };
  }

  function postRect(force) {
    var payload = rectPayload();
    var key = payload.found
      ? [payload.videoId, Math.round(payload.x), Math.round(payload.y),
         Math.round(payload.width), Math.round(payload.height),
         Math.round(payload.viewport.width), Math.round(payload.viewport.height)].join('|')
      : payload.videoId + '|none';
    if (!force && key === state.lastRectKey) { return payload; }
    state.lastRectKey = key;
    post({
      type: 'nativeVideo',
      action: 'rect',
      found: payload.found === true,
      videoId: payload.videoId,
      x: payload.x || 0,
      y: payload.y || 0,
      width: payload.width || 0,
      height: payload.height || 0,
      viewportWidth: payload.viewport.width,
      viewportHeight: payload.viewport.height,
      dpr: payload.dpr || 1
    });
    return payload;
  }

  function ensureStyle() {
    try {
      if (document.getElementById(STYLE_ID)) { return; }
      var style = document.createElement('style');
      style.id = STYLE_ID;
      // The native AVPlayerLayer lives BELOW the watch web view. Everything that would
      // paint over it in the player rect must be transparent; the web video itself is
      // still in layout (so YouTube's touch surface/controls keep their geometry) but
      // paints nothing.
      style.textContent = [
        'html.' + CLASS_NAME + ', html.' + CLASS_NAME + ' body,',
        'html.' + CLASS_NAME + ' ytm-app, html.' + CLASS_NAME + ' #app,',
        'html.' + CLASS_NAME + ' #movie_player, html.' + CLASS_NAME + ' .html5-video-player,',
        'html.' + CLASS_NAME + ' .html5-video-container, html.' + CLASS_NAME + ' .video-stream {',
        '  background: transparent !important;',
        '}',
        'html.' + CLASS_NAME + ' video.html5-main-video,',
        'html.' + CLASS_NAME + ' #movie_player video,',
        'html.' + CLASS_NAME + ' .html5-main-video {',
        '  opacity: 0 !important;',
        '  visibility: visible !important;',
        '}'
      ].join('\n');
      (document.head || document.documentElement).appendChild(style);
    } catch (e) {
      warn('ensureStyle failed: ' + e);
    }
  }

  function startRectWatch() {
    stopRectWatch();
    try {
      var el = currentVideo();
      if (typeof ResizeObserver === 'function' && el) {
        state.resizeObserver = new ResizeObserver(function () { postRect(false); });
        state.resizeObserver.observe(el);
      }
    } catch (e) { /* ignore */ }
    try {
      window.addEventListener('resize', onViewportChange, true);
      window.addEventListener('orientationchange', onViewportChange, true);
    } catch (e) { /* ignore */ }
    state.timer = setInterval(function () {
      if (!state.overlayActive) { return; }
      postRect(false);
    }, 500);
  }

  function onViewportChange() {
    if (!state.overlayActive) { return; }
    postRect(true);
  }

  function stopRectWatch() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    if (state.resizeObserver) {
      try { state.resizeObserver.disconnect(); } catch (e) { /* ignore */ }
      state.resizeObserver = null;
    }
    try {
      window.removeEventListener('resize', onViewportChange, true);
      window.removeEventListener('orientationchange', onViewportChange, true);
    } catch (e) { /* ignore */ }
  }

  function enterOverlay() {
    try {
      if (state.overlayActive) { postRect(true); return true; }
      var video = currentVideo();
      state.saved = video ? {
        videoId: videoIdFromLocation(),
        time: Number(video.currentTime) || 0,
        paused: !!video.paused,
        muted: !!video.muted
      } : null;
      state.overlayActive = true;
      window.__onlyuNativeVideoActive = true;
      ensureStyle();
      try {
        document.documentElement.classList.add(CLASS_NAME);
      } catch (e) { /* ignore */ }
      if (video) {
        try { video.pause(); } catch (e) { /* ignore */ }
        try { video.muted = true; } catch (e) { /* ignore */ }
      }
      startRectWatch();
      postRect(true);
      info('overlay enter video=' + videoIdFromLocation() +
        ' paused=' + (video && video.paused ? '1' : '0') +
        ' savedT=' + (state.saved ? Number(state.saved.time).toFixed(2) : '-') +
        ' savedPaused=' + (state.saved && state.saved.paused ? '1' : '0'));
      return true;
    } catch (e) {
      warn('enterOverlay failed: ' + e);
      return false;
    }
  }

  function exitOverlay(restoreWeb) {
    try {
      var wasActive = state.overlayActive;
      state.overlayActive = false;
      window.__onlyuNativeVideoActive = false;
      stopRectWatch();
      try {
        document.documentElement.classList.remove(CLASS_NAME);
      } catch (e) { /* ignore */ }
      var video = currentVideo();
      var saved = state.saved;
      state.saved = null;
      if (video) {
        // Always restore mute/visibility; resume the web video only when asked (fallback
        // path), and never unmute a paused web player.
        if (restoreWeb && saved && saved.videoId === videoIdFromLocation()) {
          try {
            video.muted = saved.muted;
            if (isFinite(saved.time) && Math.abs((Number(video.currentTime) || 0) - saved.time) > 0.25) {
              video.currentTime = saved.time;
            }
            if (!saved.paused) {
              var promise = video.play();
              if (promise && promise.then) {
                promise.then(function () {}, function () { /* autoplay may be blocked */ });
              }
            }
          } catch (e) { /* ignore */ }
        } else {
          try { video.muted = false; } catch (e) { /* ignore */ }
        }
      }
      if (wasActive) {
        info('overlay exit restoreWeb=' + (restoreWeb ? '1' : '0') + ' video=' + videoIdFromLocation());
      }
      return true;
    } catch (e) {
      warn('exitOverlay failed: ' + e);
      return false;
    }
  }

  // Phase 0.2: fetch a media URL from inside the page's own origin/session (with page
  // cookies + browser headers) so native can compare its URLSession probe result.
  // Result is posted asynchronously as { type:"nativeVideo", action:"urlProbe", ... }.
  function probeMediaURL(url) {
    var probeId = 'probe-' + (++state.probeSeq);
    var controller = null;
    var timer = null;
    function finish(payload) {
      if (timer) { clearTimeout(timer); timer = null; }
      try {
        post({
          type: 'nativeVideo',
          action: 'urlProbe',
          probeId: probeId,
          url: String(url || ''),
          ok: !!payload.ok,
          http: Number(payload.http) || 0,
          statusText: String(payload.statusText || ''),
          contentType: String(payload.contentType || '-'),
          contentRange: String(payload.contentRange || '-'),
          bytes: Number(payload.bytes) || 0,
          error: String(payload.error || '')
        });
      } catch (e) { /* ignore */ }
    }
    try {
      if (typeof window.fetch !== 'function') {
        finish({ ok: false, error: 'fetch-unavailable' });
        return probeId;
      }
      try { if (typeof AbortController === 'function') { controller = new AbortController(); } } catch (e) { controller = null; }
      timer = setTimeout(function () {
        try { if (controller) { controller.abort(); } } catch (e) { /* ignore */ }
        finish({ ok: false, error: 'timeout' });
      }, 8000);
      var opts = {
        method: 'GET',
        headers: { Range: 'bytes=0-1023' },
        mode: 'cors',
        credentials: 'include',
        cache: 'no-store'
      };
      if (controller) { opts.signal = controller.signal; }
      window.fetch(String(url), opts).then(function (resp) {
        var meta = {
          http: resp.status,
          statusText: resp.statusText || '',
          contentType: resp.headers ? (resp.headers.get('content-type') || '-') : '-',
          contentRange: resp.headers ? (resp.headers.get('content-range') || '-') : '-',
          ok: resp.status === 200 || resp.status === 206
        };
        return resp.arrayBuffer().then(function (buffer) {
          meta.bytes = buffer ? buffer.byteLength : 0;
          finish(meta);
        }, function (e) {
          meta.bytes = 0;
          meta.error = 'body:' + ((e && e.name) || e);
          finish(meta);
        });
      }, function (err) {
        finish({ ok: false, error: 'fetch:' + ((err && err.name) || err) });
      });
    } catch (e) {
      finish({ ok: false, error: 'sync:' + e });
    }
    return probeId;
  }

  function context() {
    var context = ytcfgGet('INNERTUBE_CONTEXT') || {};
    var client = context.client || {};
    var rect = rectPayload();
    var pageFormats = null;
    try {
      pageFormats = window.__onlyuPageFormats ||
        (window.__onlyuNativeAudio && window.__onlyuNativeAudio.pageFormats
          ? window.__onlyuNativeAudio.pageFormats() : null);
    } catch (e) { pageFormats = null; }
    var loggedIn = null;
    try { loggedIn = ytcfgGet('LOGGED_IN'); } catch (e) { loggedIn = null; }
    var sessionIndex = null;
    try { sessionIndex = ytcfgGet('SESSION_INDEX'); } catch (e) { sessionIndex = null; }
    return {
      version: VERSION,
      active: !!state.overlayActive,
      videoId: videoIdFromLocation(),
      apiKey: String(ytcfgGet('INNERTUBE_API_KEY') || ''),
      clientVersion: String(ytcfgGet('INNERTUBE_CLIENT_VERSION') || client.clientVersion || ''),
      visitorData: String(client.visitorData || ytcfgGet('VISITOR_DATA') || ''),
      hl: String(client.hl || ytcfgGet('HL') || ''),
      gl: String(client.gl || ytcfgGet('GL') || ''),
      userAgent: String(navigator.userAgent || ''),
      loggedIn: loggedIn,
      sessionIndex: sessionIndex,
      pageContext: context,
      pageFormats: pageFormats,
      rect: rect
    };
  }

  window.__onlyuNativeVideo = {
    version: VERSION,
    spike: true,
    active: function () { return !!state.overlayActive; },
    context: context,
    currentRect: function () { return rectPayload(); },
    reportRect: function () { return postRect(true); },
    probeMediaURL: probeMediaURL,
    enterOverlay: enterOverlay,
    exitOverlay: exitOverlay,
    isVideoHidden: function () {
      try { return document.documentElement.classList.contains(CLASS_NAME); } catch (e) { return false; }
    }
  };

  info('installed video=' + videoIdFromLocation());
})();
