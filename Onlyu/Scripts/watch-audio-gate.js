// Document-start gate for the watch web view. Let the player prepare its first frame
// while keeping its audio silent until the native loading cover has been removed.
(function () {
  'use strict';
  if (window.__onlyuRole !== 'watch' || window.top !== window || window.__onlyuAudioGate) { return; }
  var closed = true;
  var token = null;
  var tracked = new Map();
  // A reveal can beat the route change (native 6 s cap). It is remembered here and applied
  // once the watch route arrives; a newer begin() cancels it.
  var deferred = null;
  var deferredTimer = null;
  var proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
  var muted = proto && Object.getOwnPropertyDescriptor(proto, 'muted');
  function isVideo(el) { return !!el && String(el.tagName || '').toUpperCase() === 'VIDEO'; }
  function silence(el) {
    if (!closed || !isVideo(el) || !muted || !muted.set || !muted.get) { return; }
    try {
      if (!tracked.has(el)) { tracked.set(el, !!muted.get.call(el)); }
      muted.set.call(el, true);
    } catch (e) {}
  }
  function watchRouteId() {
    try {
      return /^\/watch\/?$/.test(location.pathname) ? new URLSearchParams(location.search).get('v') || '' : '';
    } catch (e) { return ''; }
  }
  function clearDeferred() {
    deferred = null;
    if (deferredTimer !== null) { try { clearInterval(deferredTimer); } catch (e) {} deferredTimer = null; }
  }
  function open() {
    clearDeferred();
    closed = false;
    tracked.forEach(function (wasMuted, el) {
      try {
        // An old detached player must never become audible after navigation.
        if (el.isConnected !== false) { muted.set.call(el, wasMuted); }
      } catch (e) {}
    });
    tracked.clear();
  }
  // Any watch route other than the one showing at reveal time is what the user now sees.
  function applyDeferred() {
    if (!closed || !deferred) { return; }
    var id = watchRouteId();
    if (id && (id === deferred.videoId || id !== deferred.from)) { open(); }
  }
  function scan() {
    try {
      var videos = document.querySelectorAll('video');
      for (var i = 0; i < videos.length; i++) { silence(videos[i]); }
    } catch (e) {}
  }
  if (muted && muted.configurable && muted.set && muted.get) {
    try {
      Object.defineProperty(proto, 'muted', {
        configurable: muted.configurable, enumerable: muted.enumerable, get: muted.get,
        set: function (value) {
          applyDeferred();
          if (closed && isVideo(this)) {
            tracked.set(this, !!value);
            muted.set.call(this, true);
          } else { muted.set.call(this, value); }
        }
      });
    } catch (e) {}
  }
  if (proto && typeof proto.play === 'function') {
    try {
      var play = proto.play;
      proto.play = function () { silence(this); return play.apply(this, arguments); };
    } catch (e) {}
  }
  try {
    document.addEventListener('play', function (e) { applyDeferred(); silence(e.target); }, true);
    document.addEventListener('playing', function (e) { applyDeferred(); silence(e.target); }, true);
    if (window.MutationObserver) {
      new MutationObserver(function (records) {
        if (!closed) { return; }
        records.forEach(function (record) {
          Array.prototype.forEach.call(record.addedNodes || [], function (node) {
            silence(node);
            if (node.querySelectorAll) {
              var videos = node.querySelectorAll('video');
              for (var i = 0; i < videos.length; i++) { silence(videos[i]); }
            }
          });
        });
      })
        .observe(document, { childList: true, subtree: true });
    }
  } catch (e) {}
  window.__onlyuAudioGate = {
    // For a video that starts without a loading cover.
    open: function () { token = null; open(); },
    begin: function (next) { clearDeferred(); closed = true; token = String(next); scan(); },
    release: function (expected, videoId) {
      if (!closed) { return false; }
      if (videoId && watchRouteId() !== videoId) {
        if (token === String(expected)) {
          clearDeferred();
          deferred = { videoId: videoId, from: watchRouteId() };
          if (typeof setInterval === 'function') { deferredTimer = setInterval(applyDeferred, 250); }
        }
        return false;
      }
      if (token !== String(expected)) {
        // A document can reach the native reveal cap before attach() runs.
        // Only permit this fallback for the actual target watch route.
        if (token !== null || !videoId) { return false; }
      }
      open();
      return true;
    }
  };
  scan();
})();
