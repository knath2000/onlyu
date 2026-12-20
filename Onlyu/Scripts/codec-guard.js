// Onlyu — codec-guard.js
// Injection: document start, all frames, page world.
// Spec: docs/USERSCRIPTS.md §0.
//
// Why: YouTube serves 1440p/2160p as VP9 or AV1. iPhones before A17 Pro have no AV1 hardware
// decoder, and third-party apps cannot use the private VP9 hardware-decoder entitlement, so
// WKWebView software-decodes those streams and drops frames. H.264 (up to 1080p) is
// hardware-decoded and smooth.
//
// The native shell asks WebKit to require hardware decode for VP9/AV1
// (`WebViewConfigurationBuilder`). This script is the fail-soft JS fallback: it hides those
// codecs from YouTube's `MediaSource.isTypeSupported` / `canPlayType` probes when the native
// policy is not active. AV1 is left alone when the native policy is active, so A17 Pro and
// later can still use hardware AV1 for 4K.
(function () {
  'use strict';

  var VERSION = '0.1.0';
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

  // Non-YouTube pages (including accounts.google.com) keep their normal codec support.
  if (!onYouTubeHost()) { return; }

  var nativeHardware = false;
  try {
    nativeHardware = !!(window.__onlyuMediaPolicy && window.__onlyuMediaPolicy.hardwareDecodeRequired);
  } catch (e) { nativeHardware = false; }

  var VP9_RE = /\bvp0?9\b/i;
  var AV1_RE = /\bav0?1\b/i;
  var logged = {};

  function isBlocked(type) {
    var value = String(type || '');
    // No iPhone gives a third-party app a hardware VP9 decoder, so hide it on every device.
    if (VP9_RE.test(value)) { return true; }
    // With the native policy active, let WebKit answer for AV1: true only when the device
    // has an AV1 hardware decoder (A17 Pro and later), false on A16 and earlier.
    if (AV1_RE.test(value)) { return !nativeHardware; }
    return false;
  }

  function note(type) {
    var key = VP9_RE.test(type) ? 'vp9' : 'av1';
    if (logged[key]) { return; }
    logged[key] = true;
    log('info', 'codec guard: hid ' + key.toUpperCase() + ' from the player (' +
      (nativeHardware ? 'native hardware policy active' : 'JS fallback') + ')');
  }

  function markGuarded(fn) {
    try { Object.defineProperty(fn, '__onlyuGuarded', { value: true }); } catch (e) {}
    return fn;
  }

  function patchStatic(target, name) {
    if (!target || typeof target[name] !== 'function') { return; }
    var original = target[name];
    if (original.__onlyuGuarded) { return; }
    var wrapped = markGuarded(function (type) {
      if (isBlocked(type)) { note(type); return false; }
      return original.apply(this, arguments);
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
      if (isBlocked(type)) { note(type); return ''; }
      return original.apply(this, arguments);
    });
    try {
      Object.defineProperty(proto, 'canPlayType', { configurable: true, writable: true, value: wrapped });
    } catch (e) {
      try { proto.canPlayType = wrapped; } catch (e2) {}
    }
  }

  try {
    patchStatic(window.MediaSource, 'isTypeSupported');
  } catch (e) {
    log('warn', 'codec guard: MediaSource patch failed (' + e + ')');
  }
  try {
    patchCanPlayType();
  } catch (e) {
    log('warn', 'codec guard: canPlayType patch failed (' + e + ')');
  }

  log('debug', 'codec guard installed; native hardware policy=' + String(nativeHardware));
})();
