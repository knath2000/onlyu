// Onlyu — codec-guard.js
// Injection: document start, all frames, page world.
// Spec: docs/USERSCRIPTS.md §0.
//
// Why: YouTube serves 1440p/2160p as VP9 or AV1. The iPhone 14 Pro (A16) has a hardware VP9
// decoder that WebKit uses (MediaCapabilities reports VP9 4K60 as powerEfficient), and no AV1
// decoder at all. Until v0.7.0 this script hid VP9 outright; that was wrong and capped every
// video at 1080p. Since v0.8.0 the script is a thin safety net on top of WebKit:
//
// - Video codecs are never hidden. WebKit on iOS only accepts VP9 when its hardware decoder is
//   available, and only accepts AV1 on A17 Pro and later, so it is the correct authority.
// - The only thing still guarded is 10-bit VP9 (Profile 2): that path is software on Apple
//   silicon and is what stuttered before. It is hidden only where the native hardware policy
//   is not active, and only after WebKit itself reports support for it, so devices without
//   WebKit VP9 support (where YouTube never reaches 10-bit anyway) are untouched.
(function () {
  'use strict';

  var VERSION = '0.2.0';
  var SCRIPT = 'codec-guard';

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuCodec) { return; }
  window.__onlyuCodec = { version: VERSION };
  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }

  // Non-YouTube pages (including accounts.google.com) are left alone entirely.
  if (!onYouTubeHost()) { return; }

  var nativeHardware = false;
  try {
    nativeHardware = !!(window.__onlyuMediaPolicy && window.__onlyuMediaPolicy.hardwareDecodeRequired);
  } catch (e) { nativeHardware = false; }

  // VP9 Profile 2 / Main 10, e.g. `vp09.02.50.10`, `vp9.2`. Profile digit is the second field
  // after the dot. String probes YouTube sometimes uses (`vp9.2`) are covered too.
  var VP9_10BIT_RE = /\bvp0?9\.(?:0?2)(?:[.\s'",;)]|$)|\bvp0?9\.2\b/i;
  var logged = false;

  function note(type) {
    if (logged) { return; }
    logged = true;
    log('info', 'codec guard: hid 10-bit VP9 from the player (JS fallback): ' + String(type).slice(0, 80));
  }

  function markGuarded(fn) {
    try { Object.defineProperty(fn, '__onlyuGuarded', { value: true }); } catch (e) {}
    return fn;
  }

  // Patch a static method that answers codec probes. `blocked` receives the original answer.
  function patchStatic(target, name, blocked) {
    if (!target || typeof target[name] !== 'function') { return; }
    var original = target[name];
    if (original.__onlyuGuarded) { return; }
    var wrapped = markGuarded(function (type) {
      var answer = original.apply(this, arguments);
      if (answer && blocked(type)) { note(type); return false; }
      return answer;
    });
    try {
      Object.defineProperty(target, name, { configurable: true, writable: true, value: wrapped });
    } catch (e) {
      try { target[name] = wrapped; } catch (e2) {}
    }
  }

  function patchCanPlayType() {
    var proto = window.HTMLMediaElement && HTMLMediaElement.prototype;
    if (!proto || typeof proto.canPlayType !== 'function') { return; }
    var original = proto.canPlayType;
    if (original.__onlyuGuarded) { return; }
    var wrapped = markGuarded(function (type) {
      var answer = original.apply(this, arguments);
      if (answer && blocked(type)) { note(type); return ''; }
      return answer;
    });
    try {
      Object.defineProperty(proto, 'canPlayType', { configurable: true, writable: true, value: wrapped });
    } catch (e) {
      try { proto.canPlayType = wrapped; } catch (e2) {}
    }
  }

  function blocked(type) {
    // The native hardware-decode policy (if WebKit keeps the private keys) already answers.
    // 8-bit VP9, AV1 and everything else are always WebKit's call.
    if (nativeHardware) { return false; }
    return VP9_10BIT_RE.test(String(type || ''));
  }

  try {
    patchStatic(window.MediaSource, 'isTypeSupported', blocked);
  } catch (e) {
    log('warn', 'codec guard: MediaSource patch failed (' + e + ')');
  }
  try {
    patchCanPlayType();
  } catch (e) {
    log('warn', 'codec guard: canPlayType patch failed (' + e + ')');
  }

  // YouTube also probes asynchronously through MediaCapabilities. Patch it when present; the
  // promise answer is rewritten rather than the call being refused.
  try {
    var capabilities = navigator && navigator.mediaCapabilities;
    if (capabilities && typeof capabilities.decodingInfo === 'function') {
      var originalDecodingInfo = capabilities.decodingInfo;
      if (!originalDecodingInfo.__onlyuGuarded) {
        var wrappedDecodingInfo = markGuarded(function (configuration) {
          var promise = originalDecodingInfo.apply(this, arguments);
          try {
            return promise.then(function (info) {
              var type = configuration && configuration.video && configuration.video.contentType;
              if (info && info.supported && blocked(type)) {
                note(type);
                return { supported: false, smooth: false, powerEfficient: false };
              }
              return info;
            }, function (error) { throw error; });
          } catch (e) { return promise; }
        });
        try {
          Object.defineProperty(capabilities, 'decodingInfo', {
            configurable: true, writable: true, value: wrappedDecodingInfo
          });
        } catch (e) {
          try { capabilities.decodingInfo = wrappedDecodingInfo; } catch (e2) {}
        }
      }
    }
  } catch (e) {
    log('warn', 'codec guard: MediaCapabilities patch failed (' + e + ')');
  }

  log('debug', 'codec guard installed; native hardware policy=' + String(nativeHardware) +
    '; VP9/AV1 left to WebKit' + (nativeHardware ? '' : ', 10-bit VP9 hidden when reported'));
})();
