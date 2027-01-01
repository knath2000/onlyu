// Onlyu — media-tap.js
// Injection: document start, top frame, watch web view, iOS 26.2 or later.
// Spec: docs/USERSCRIPTS.md §13. Native side: App/NativeHighResPlayback.swift.
//
// Lets the video data YouTube's own player receives feed the native player in 1440p or 2160p.
// It watches what the page appends to its media buffers and, only while native asks for it, posts
// copies. The page's own call always goes first and unchanged. Encrypted video is never copied.
(function () {
  'use strict';

  var VERSION = '0.5.0';
  var SCRIPT = 'media-tap';
  var CHUNK = 512 * 1024;
  // Copies waiting to be sent. Past this they are dropped and counted, so memory stays bounded.
  var MAX_QUEUED = 64 * 1024 * 1024;

  function handler(name) {
    try { return window.webkit.messageHandlers[name] || null; } catch (e) { return null; }
  }

  function post(payload) {
    try { handler('onlyu').postMessage(payload); } catch (e) { /* never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuMediaTap || window.__onlyuRole !== 'watch') { return; }

  var HOST_RE = /(^|\.)youtube\.com$/;
  if (!HOST_RE.test(String(location.hostname || ''))) { return; }

  var tracks = [];          // one per SourceBuffer
  var copying = false;
  var encrypted = false;
  var workers = 0;
  var queue = [];
  var queued = 0;
  var sending = false;
  var sent = { bytes: 0, messages: 0, dropped: 0, maxMs: 0 };
  var copyMs = 0;

  // ===========================================================================
  // What an append holds
  // ===========================================================================

  function bytesOf(data) {
    if (data instanceof ArrayBuffer) { return new Uint8Array(data); }
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }

  // The first element or box, by its first bytes.
  function kindOf(b) {
    if (b.length < 8) { return 'short'; }
    var id = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    if (id === 0x1A45DFA3) { return 'webm-head'; }
    if (id === 0x1C53BB6B) { return 'webm-cues'; }
    if (id === 0x1F43B675) { return 'webm-cluster'; }
    var name = String.fromCharCode(b[4], b[5], b[6], b[7]);
    return /^(ftyp|styp|sidx|moov|moof|mdat)$/.test(name) ? 'mp4-' + name : 'part';
  }

  function note(track, data) {
    var b = bytesOf(data);
    var kind = kindOf(b);
    track.bytes += b.length;
    track.appends += 1;
    track.kinds[kind] = (track.kinds[kind] || 0) + 1;
    track.last = Date.now();
    if (kind === 'webm-cues') { track.cues = true; }
    if (!copying || encrypted) { return; }
    // After a loss the rest of that cluster or fragment is useless.
    if (/^(webm-head|webm-cluster|mp4-ftyp|mp4-moof)$/.test(kind)) { track.lost = false; }
    if (track.lost || queued + b.length > MAX_QUEUED) { track.lost = true; sent.dropped += b.length; return; }
    var started = performance.now();
    // The page may reuse its buffer, so this has to be copied now.
    var copy = b.slice();
    copyMs = Math.max(copyMs, performance.now() - started);
    for (var at = 0; at < copy.length; at += CHUNK) {
      queue.push({ track: track.index, mime: track.mime, starts: at === 0, data: copy.subarray(at, at + CHUNK) });
    }
    queued += copy.length;
    send();
  }

  // One at a time, so the order holds. The encoding happens off the page's main thread.
  function send() {
    if (sending || !queue.length) { return; }
    sending = true;
    var item = queue.shift();
    var started = performance.now();
    function next() { queued -= item.data.length; sending = false; send(); }
    try {
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var text = String(reader.result);
          var tap = handler('onlyuTap');
          if (copying && tap) {
            tap.postMessage({ track: item.track, mime: item.mime, starts: item.starts, bytes: item.data.length,
              data: text.slice(text.indexOf(',') + 1) });
            sent.bytes += item.data.length;
            sent.messages += 1;
            sent.maxMs = Math.max(sent.maxMs, performance.now() - started);
          }
        } catch (e) { sent.dropped += item.data.length; }
        next();
      };
      reader.onerror = function () { sent.dropped += item.data.length; next(); };
      reader.readAsDataURL(new Blob([item.data]));
    } catch (e) { sent.dropped += item.data.length; next(); }
  }

  // ===========================================================================
  // Hooks
  // ===========================================================================

  // Where the method really is: iPhones expose only ManagedMediaSource and ManagedSourceBuffer,
  // which inherit from classes that have no global name.
  function ownerOf(type, name) {
    var owner = type && type.prototype;
    while (owner && !Object.prototype.hasOwnProperty.call(owner, name)) { owner = Object.getPrototypeOf(owner); }
    return owner;
  }

  var wrapped = [];

  function wrap(type, name, after) {
    var target = ownerOf(type, name);
    if (!target || typeof target[name] !== 'function') { return; }
    var original = target[name];
    if (wrapped.indexOf(original) !== -1) { return; }
    target[name] = function () {
      var result = original.apply(this, arguments);
      try { after(this, arguments, result); } catch (e) { /* the page's call already went through */ }
      return result;
    };
    wrapped.push(target[name]);
  }

  // By buffer, without holding on to it.
  var known = new WeakMap();

  function hookSource(name) {
    wrap(window[name], 'addSourceBuffer', function (source, args, buffer) {
      var track = { index: tracks.length, mime: String(args[0]), source: source.constructor.name, bytes: 0,
        appends: 0, kinds: {}, cues: false, last: 0, lost: false };
      tracks.push(track);
      known.set(buffer, track);
    });
  }

  function hookBuffer(name) {
    wrap(window[name], 'appendBuffer', function (buffer, args) {
      var track = known.get(buffer);
      if (track) { note(track, args[0]); }
    });
    wrap(window[name], 'changeType', function (buffer, args) {
      var track = known.get(buffer);
      if (track) { track.mime = String(args[0]); }
    });
  }

  ['MediaSource', 'ManagedMediaSource'].forEach(hookSource);
  ['SourceBuffer', 'ManagedSourceBuffer'].forEach(hookBuffer);
  document.addEventListener('encrypted', function () { encrypted = true; copying = false; queue = []; queued = 0; }, true);
  try {
    var NativeWorker = window.Worker;
    if (NativeWorker) {
      window.Worker = new Proxy(NativeWorker, {
        construct: function (target, args) { workers += 1; return Reflect.construct(target, args); }
      });
    }
  } catch (e) {}

  // ---------------------------------------------------------------------------
  // The seek index. The page's player keeps it to itself instead of appending it, so it is read as
  // the page's own downloads pass by. No request is made and nothing is changed.
  // ---------------------------------------------------------------------------

  var indexes = {};         // segment times in ms, by the WebM file's size or the MP4 header's key
  var MAX_INDEX = 256 * 1024;

  // A WebM number at `at`: [value, length], or null.
  function number(b, at) {
    var first = b[at];
    if (!first) { return null; }
    var length = Math.clz32(first) - 23;
    if (at + length > b.length) { return null; }
    var value = first & ((1 << (8 - length)) - 1);
    for (var i = 1; i < length; i++) { value = value * 256 + b[at + i]; }
    return [value, length];
  }

  function isAt(b, at, c0, c1, c2, c3) {
    return b[at] === c0 && b[at + 1] === c1 && b[at + 2] === c2 && b[at + 3] === c3;
  }

  // The times in a whole index, or null if it isn't one.
  function timesIn(b, from, to) {
    var times = [];
    while (from < to) {
      var size = b[from] === 0xBB && number(b, from + 1);
      if (!size) { return null; }
      var at = from + 1 + size[1];
      from = at + size[0];
      var length = b[at] === 0xB3 && number(b, at + 1);
      if (!length || from > to) { return null; }
      var time = 0;
      for (var i = 0; i < length[0]; i++) { time = time * 256 + b[at + 1 + length[1] + i]; }
      if (times.length && time <= times[times.length - 1]) { return null; }
      times.push(time);
    }
    return times.length ? times : null;
  }

  function sendIndex(size) {
    try { handler('onlyuTap').postMessage({ index: Number(size), times: indexes[size] }); } catch (e) {}
  }

  // Looks through one downloaded piece. Returns what to put before the next one, if an index was cut.
  function findIndex(b) {
    var fileSize = null;
    for (var at = b.indexOf(0x1A); at !== -1; at = b.indexOf(0x1A, at + 1)) {
      if (!isAt(b, at, 0x1A, 0x45, 0xDF, 0xA3)) { continue; }
      // The file's size stands right after this first element.
      var head = number(b, at + 4);
      var segment = head ? at + 4 + head[1] + head[0] : b.length;
      fileSize = isAt(b, segment, 0x18, 0x53, 0x80, 0x67) ? number(b, segment + 4) : null;
      if (!fileSize || indexes[fileSize[0]]) { continue; }
      var end = Math.min(b.length, at + 4096);
      for (var i = segment; i < end; i++) {
        // Followed by its first entry: the seek head only names it.
        if (!isAt(b, i, 0x1C, 0x53, 0xBB, 0x6B)) { continue; }
        var size = number(b, i + 4);
        if (!size || size[0] > MAX_INDEX || b[i + 4 + size[1]] !== 0xBB) { continue; }
        var from = i + 4 + size[1];
        if (from + size[0] > b.length) { return b.slice(at); }
        var times = timesIn(b, from, from + size[0]);
        if (times) {
          indexes[fileSize[0]] = times;
          log('info', 'index file=' + fileSize[0] + ' segments=' + times.length);
          if (copying) { sendIndex(fileSize[0]); }
        } else { log('warn', 'index not understood, ' + size[0] + ' bytes'); }
        break;
      }
    }
    return null;
  }

  function uint(b, at) { return ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0; }

  // FNV-1a of an MP4's header, in a range no file size reaches. MP4Parser.key does the same.
  function keyOf(b, from, to) {
    var hash = 0x811C9DC5;
    for (var i = from; i < to; i++) { hash = Math.imul(hash ^ b[i], 0x01000193) >>> 0; }
    return Math.pow(2, 40) + hash;
  }

  // The times in a whole `sidx` box, or null if it isn't one.
  function timesInBox(b, from, to) {
    var wide = b[from + 8] === 1;
    var at = from + (wide ? 40 : 32);
    if (at > to) { return null; }
    var scale = uint(b, from + 16);
    var time = wide ? uint(b, from + 20) * 4294967296 + uint(b, from + 24) : uint(b, from + 20);
    var count = (b[at - 2] << 8) | b[at - 1];
    if (!scale || !count || at + count * 12 > to) { return null; }
    var times = [];
    for (var i = 0; i < count; i++, at += 12) {
      // One that points to another index.
      if (b[at] & 0x80) { return null; }
      times.push(Math.round(time * 1000 / scale));
      time += uint(b, at + 4);
    }
    return times;
  }

  // The same for MP4: `ftyp` and `moov`, then the index.
  function findBoxIndex(b) {
    for (var f = b.indexOf(0x66); f !== -1; f = b.indexOf(0x66, f + 1)) {
      var at = f - 4;
      if (at < 0 || !isAt(b, f, 0x66, 0x74, 0x79, 0x70)) { continue; }
      var moov = at + uint(b, at);
      if (moov - at < 8 || moov - at > 256) { continue; }
      if (moov + 8 > b.length) { return b.slice(at); }
      if (!isAt(b, moov + 4, 0x6D, 0x6F, 0x6F, 0x76)) { continue; }
      var index = moov + uint(b, moov);
      if (index - at > MAX_INDEX) { continue; }
      if (index + 8 > b.length) { return b.slice(at); }
      if (!isAt(b, index + 4, 0x73, 0x69, 0x64, 0x78)) { continue; }
      var end = index + uint(b, index);
      if (end - at > MAX_INDEX) { continue; }
      var key = keyOf(b, at, index);
      if (indexes[key]) { continue; }
      if (end > b.length) { return b.slice(at); }
      var times = timesInBox(b, index, end);
      if (times) {
        indexes[key] = times;
        log('info', 'index mp4 segments=' + times.length);
        if (copying) { sendIndex(key); }
      } else { log('warn', 'mp4 index not understood, ' + (end - index) + ' bytes'); }
    }
    return null;
  }

  var cut = new WeakMap();  // reader: the start of an index that its next piece completes

  try {
    var readers = window.ReadableStreamDefaultReader.prototype;
    var read = readers.read;
    readers.read = function () {
      var reader = this;
      var result = read.apply(this, arguments);
      result.then(function (answer) {
        var value = answer && answer.value;
        if (!value || !value.byteLength || encrypted) { return; }
        var b = bytesOf(value);
        var before = cut.get(reader);
        if (before) {
          var joined = new Uint8Array(before.length + b.length);
          joined.set(before);
          joined.set(b, before.length);
          b = joined;
          cut.delete(reader);
        }
        var rest = findIndex(b);
        var boxes = findBoxIndex(b);
        // The one that starts first holds the other.
        if (boxes && (!rest || boxes.length > rest.length)) { rest = boxes; }
        if (rest && rest.length < MAX_INDEX) { cut.set(reader, rest); }
      }).catch(function () { /* the page gets its own answer */ });
      return result;
    };
  } catch (e) { log('warn', 'no index: ' + e); }

  // ===========================================================================
  // For native
  // ===========================================================================

  function video() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function player() { return document.getElementById('movie_player'); }

  function start() {
    sent = { bytes: 0, messages: 0, dropped: 0, maxMs: 0 };
    copyMs = 0;
    copying = !encrypted && !!handler('onlyuTap');
    if (copying) { Object.keys(indexes).forEach(sendIndex); }
    log('info', 'copying=' + (copying ? 1 : 0) + ' encrypted=' + (encrypted ? 1 : 0));
    return copying;
  }

  function stop() { copying = false; queue = []; queued = 0; }

  var LEVELS = { 2160: 'hd2160', 1440: 'hd1440', 1080: 'hd1080', 720: 'hd720', 480: 'large', 360: 'medium', 240: 'small', 144: 'tiny' };

  function levels() {
    try { return player().getAvailableQualityLevels() || []; } catch (e) { return []; }
  }

  // Which of 2160 and 1440 the page has for this video, as "2160,1440". Null while it shows another.
  function offers(videoId) {
    try {
      if (encrypted || player().getVideoData().video_id !== videoId) { return null; }
      var has = levels();
      return [2160, 1440].filter(function (height) { return has.indexOf(LEVELS[height]) !== -1; }).join(',');
    } catch (e) { return null; }
  }

  // The best height up to `max` the page has for this video. Null until it shows it and knows.
  function best(videoId, max) {
    try {
      if (encrypted || player().getVideoData().video_id !== videoId) { return null; }
      var has = levels();
      var heights = Object.keys(LEVELS).map(Number).filter(function (height) {
        return height <= max && has.indexOf(LEVELS[height]) !== -1;
      });
      return heights.length ? Math.max.apply(null, heights) : null;
    } catch (e) { return null; }
  }

  // Null if the page doesn't have that height, or its player has no such function.
  function askQuality(height) {
    try {
      var has = levels();
      var pick = LEVELS[height];
      // The list is empty for a moment after a load.
      if (!pick || (has.length && has.indexOf(pick) === -1)) { return null; }
      player().setPlaybackQualityRange(pick, pick);
      return pick + ' of ' + has.join(',');
    } catch (e) { return null; }
  }

  function stats() {
    var v = video();
    var ahead = 0;
    var frames = {};
    var quality = '';
    var srcKind = 'none';
    try {
      for (var i = 0; v && i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 0.25 && v.buffered.end(i) > v.currentTime) {
          ahead = v.buffered.end(i) - v.currentTime;
        }
      }
      frames = v ? v.getVideoPlaybackQuality() : {};
    } catch (e) {}
    try { quality = player().getPlaybackQuality(); } catch (e) {}
    try {
      if (v && v.srcObject) { srcKind = v.srcObject.constructor.name; }
      else if (v && v.currentSrc) { srcKind = v.currentSrc.split(':')[0]; }
      else if (v && v.querySelector('source')) { srcKind = 'source'; }
    } catch (e) {}
    return JSON.stringify({
      time: v ? v.currentTime : -1, paused: v ? v.paused : true, muted: v ? v.muted : false,
      width: v ? v.videoWidth : 0, height: v ? v.videoHeight : 0, ahead: ahead, quality: String(quality),
      frames: frames.totalVideoFrames || 0, droppedFrames: frames.droppedVideoFrames || 0,
      src: srcKind, workers: workers, encrypted: encrypted, hidden: document.hidden,
      queued: queued, sent: sent, copyMs: copyMs, tracks: tracks.slice(-4)
    });
  }

  // ---------------------------------------------------------------------------
  // Feeding native. The page's video stays paused (native-player.js holds it) and is moved along
  // just ahead of native, so that it loads the next part without playing it.
  // ---------------------------------------------------------------------------

  var wasMuted = null;

  function mute() {
    var v = video();
    if (!v) { return; }
    if (wasMuted === null) { wasMuted = v.muted; }
    if (!v.muted) { v.muted = true; }
  }

  // Loads the same video again from `time`: what the page has already is not sent twice.
  function load(videoId, time, height) {
    var p = player();
    if (!p || typeof p.loadVideoById !== 'function' || encrypted) { return false; }
    // Before, because the list is empty for a moment after.
    var asked = askQuality(height);
    if (!asked || (!copying && !start())) { return false; }
    mute();
    p.loadVideoById({ videoId: videoId, startSeconds: Math.max(0, time) });
    askQuality(height);
    mute();
    return asked;
  }

  // Native lacks the data from `time` on. `stuck`: nothing came for a while.
  function feed(time, stuck) {
    var v = video();
    var p = player();
    if (!v || !p || !copying) { return null; }
    mute();
    var lead = time - v.currentTime;
    // A move can cut off what is being loaded, so not for every part.
    if (lead < -0.5 || lead >= 10 || (stuck && lead >= 1.5)) { p.seekTo(Math.max(0, time - 1), true); }
    return stats();
  }

  function endFeed() {
    stop();
    var v = video();
    if (v && wasMuted === false) { v.muted = false; }
    wasMuted = null;
    try { player().setPlaybackQualityRange('auto', 'auto'); } catch (e) {}
    return true;
  }

  window.__onlyuMediaTap = {
    version: VERSION, start: start, stop: stop, askQuality: askQuality, stats: stats, offers: offers, best: best,
    load: load, feed: feed, endFeed: endFeed
  };
  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
})();
