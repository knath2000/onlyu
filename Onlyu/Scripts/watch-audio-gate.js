// Document-start gate for the watch web view. Let the player prepare its first frame
// while keeping its audio silent until the native loading cover has been removed.
(function () {
  'use strict';
  if (window.__onlyuRole !== 'watch' || window.top !== window || window.__onlyuAudioGate) { return; }
  var closed = true;
  var token = null;
  var tracked = new Map();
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
    document.addEventListener('play', function (e) { silence(e.target); }, true);
    document.addEventListener('playing', function (e) { silence(e.target); }, true);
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
    begin: function (next) { closed = true; token = String(next); scan(); },
    release: function (expected, videoId) {
      if (!closed) { return false; }
      if (videoId) {
        try {
          if (!/^\/watch\/?$/.test(location.pathname) ||
              new URLSearchParams(location.search).get('v') !== videoId) { return false; }
        } catch (e) { return false; }
      }
      if (token !== String(expected)) {
        // A document can reach the native reveal cap before attach() runs.
        // Only permit this fallback for the actual target watch route.
        try {
          if (token !== null || !videoId || !/^\/watch\/?$/.test(location.pathname) ||
              new URLSearchParams(location.search).get('v') !== videoId) { return false; }
        } catch (e) { return false; }
      }
      closed = false;
      tracked.forEach(function (wasMuted, el) {
        try {
          // An old detached player must never become audible after navigation.
          if (el.isConnected !== false) { muted.set.call(el, wasMuted); }
        } catch (e) {}
      });
      tracked.clear();
      return true;
    }
  };
  scan();
})();
