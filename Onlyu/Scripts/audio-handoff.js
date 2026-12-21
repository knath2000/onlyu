// Onlyu — audio-handoff.js (FEASIBILITY SPIKE, step 1)
// Injection: document start, top frame.
// Spec: docs/USERSCRIPTS.md §2b.
//
// What this spike tests (and nothing more):
//   1. Can we mirror YouTube's audio MediaSource SourceBuffer into a second, hidden
//      <audio> element (an "Audio" media session in WebKit, which has no background or
//      lock-screen playback restriction)?
//   2. Does that <audio> element keep playing, with no pause event, when the app goes to
//      the background or the screen locks?
//   3. How closely can its clock follow the video in the foreground (drift)?
//
// It is intentionally enabled for every top-frame YouTube page (SPIKE_ENABLED below).
// When a main <video> is playing from an MSE MediaSource with an audio SourceBuffer, the
// script mirrors every audio append/remove into a hidden <audio> element, syncs it to the
// video, starts it muted, and atomically swaps the audible output: shadow unmuted,
// video muted. WebKit then pauses the (muted) video on backgrounding while the shadow
// audio keeps playing. On foreground return the video is re-synced to the shadow clock.
//
// No handoff is attempted for YouTube UI state / auto-advance in this step; the video
// element stays the visible player and is re-synced when the app returns.
//
// Diagnostics: filter the hidden diagnostics sheet / os_log for "audio-handoff" or open
// the Safari Web Inspector console and inspect window.__onlyuHandoff.status().
//   spike: SWAPPED ...          shadow is now the audible source
//   spike: tick ...             periodic shadow/video state + drift
//   spike: hook LEAVE ...       app leaving foreground (from background.js)
//   spike: hook ENTER ...       app returning; video re-synced to shadow
//   spike: FAIL ...             shadow failed; video audio restored
// Disable without deleting: set SPIKE_ENABLED = false and rebuild, or remove the
// `audio-handoff` module from ScriptLoader.modules.
(function () {
  'use strict';

  var VERSION = '0.1.2-spike';
  var SCRIPT = 'audio-handoff';
  var SPIKE_ENABLED = true;

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }
  function info(message) { log('info', 'spike: ' + message); }
  function warn(message) { log('warn', 'spike: ' + message); }

  if (window.__onlyuHandoff) { return; }

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }
  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  // Passive marker in sub-frames and non-YouTube hosts: background.js calls the hooks
  // only in the active top YouTube frame, but expose safe no-ops everywhere.
  var api = window.__onlyuHandoff = {
    version: VERSION,
    spike: true,
    active: function () { return false; },
    status: function () { return { version: VERSION, passive: true }; },
    onLeaveForeground: function () {},
    onEnterForeground: function () {},
    disable: function () {}
  };

  // Only the watch web view owns the video player. Skipping the browse web view avoids
  // mirroring home-feed preview videos and keeps the diagnostics log clean.
  var isWatchSurface = false;
  try {
    isWatchSurface = window.__onlyuRole
      ? String(window.__onlyuRole) === 'watch'
      : /^\/(watch|shorts)\b/.test(String(location.pathname || ''));
  } catch (e) { isWatchSurface = false; }

  if (!SPIKE_ENABLED || !onYouTubeHost() || !isTopFrame || !isWatchSurface) {
    post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
    return;
  }

  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });

  // Ask WebKit to put the page's audio session in the playback category. On lock, sessions
  // left in "auto"/ambient can be interrupted even for <audio>; this forces MediaPlayback.
  (function setupPageAudioSession() {
    try {
      var as = (typeof navigator !== 'undefined' && navigator.audioSession) || null;
      if (!as) { info('navigator.audioSession unavailable'); return; }
      var beforeType = '';
      var beforeState = '';
      try { beforeType = String(as.type); } catch (e) {}
      try { beforeState = String(as.state); } catch (e) {}
      try { as.type = 'playback'; } catch (e) { warn('navigator.audioSession.type=playback failed: ' + e); }
      var afterType = '';
      try { afterType = String(as.type); } catch (e) {}
      info('page audioSession type ' + beforeType + ' -> ' + afterType + ' state=' + beforeState);
    } catch (e) {
      warn('navigator.audioSession setup failed: ' + e);
    }
  })();

  // ===========================================================================
  // Constants
  // ===========================================================================

  var MAX_QUEUE_OPS = 400;
  var MAX_QUEUE_BYTES = 32 * 1024 * 1024;
  var DRIFT_RESYNC_SECONDS = 0.35;      // foreground: seek shadow when it drifts more than this
  var INITIAL_SWAP_SECONDS = 0.5;       // foreground: max drift allowed at the initial swap
  var SYNC_DEADBAND_SECONDS = 0.08;     // don't seek for tiny deltas
  var TICK_MS = 500;
  var LOG_EVERY_MS = 3000;
  var USER_PAUSE_LOOKBACK_MS = 1500;    // a video pause this soon after a page interaction is a user pause

  var state = {
    failed: false,
    activeVideo: null,
    activeMS: null,
    realSB: null,
    shadowRec: null,
    shadow: null,
    shadowMS: null,
    shadowSB: null,
    shadowOpen: false,
    queue: [],
    queuedBytes: 0,
    appending: false,
    shadowStarted: false,
    swapped: false,
    savedMuted: false,
    settingMute: false,
    userPaused: false,
    inBackground: false,
    pausedVideoForBackground: false,
    appendOps: 0,
    mirroredOps: 0,
    lastPauseAt: 0,
    lastInteractionAt: 0,
    lastLogAt: 0,
    lastPlayErrorAt: 0,
    lastResyncLogAt: 0,
    startedAt: Date.now()
  };

  var mediaSourcesByURL = Object.create(null);
  var shadowMediaSources = new WeakSet();
  var recsByMS = new WeakMap();         // real MediaSource -> [{ sb, type, ms, mirror, appends }]
  var boundVideos = new WeakSet();
  var tickTimer = null;

  function nowText() {
    return String(Date.now() - state.startedAt);
  }
  function secondsText(value) {
    return (typeof value === 'number' && isFinite(value)) ? value.toFixed(2) : '-';
  }
  function shadowStateText() {
    var shadow = state.shadow;
    if (!shadow) { return 'shadow=-'; }
    var vTracks = '-';
    var aTracks = '-';
    try { vTracks = shadow.videoTracks ? shadow.videoTracks.length : '-'; } catch (e) {}
    try { aTracks = shadow.audioTracks ? shadow.audioTracks.length : '-'; } catch (e) {}
    return 'muted=' + String(!!shadow.muted) + ' vol=' + shadow.volume +
      ' videoTracks=' + vTracks + ' audioTracks=' + aTracks + ' readyState=' + shadow.readyState;
  }
  // Keep the shadow genuinely audible: never inherit a 0 video volume (YouTube may start
  // muted/zeroed); only follow a user volume slider when it is above zero.
  function audibleVolume(video) {
    var v = 1;
    try { v = Number(video.volume); } catch (e) { v = 1; }
    if (!(v > 0) || !isFinite(v)) { return 1; }
    return Math.min(1, v);
  }
  function copyBytes(data) {
    try {
      if (!data) { return null; }
      if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) {
        return data.slice(0);
      }
      if (data.buffer && typeof data.byteLength === 'number') {
        var offset = data.byteOffset || 0;
        return data.buffer.slice(offset, offset + data.byteLength);
      }
    } catch (e) { /* fall through */ }
    return null;
  }

  // ===========================================================================
  // Hook URL.createObjectURL to map blob: URLs back to MediaSource objects.
  // ===========================================================================

  function isMediaSourceLike(obj) {
    return !!(obj && typeof obj.addSourceBuffer === 'function');
  }

  try {
    if (window.URL && typeof URL.createObjectURL === 'function') {
      var origCreateObjectURL = URL.createObjectURL;
      if (!origCreateObjectURL.__onlyuHandoffWrapped) {
        var wrappedCreate = function (obj) {
          var url = origCreateObjectURL.apply(this, arguments);
          try {
            if (isMediaSourceLike(obj)) {
              mediaSourcesByURL[url] = {
                ms: obj,
                shadow: shadowMediaSources.has(obj)
              };
            }
          } catch (e) { /* ignore */ }
          return url;
        };
        wrappedCreate.__onlyuHandoffWrapped = true;
        URL.createObjectURL = wrappedCreate;
      }
    } else {
      warn('URL.createObjectURL unavailable; cannot map blobs to MediaSource');
    }
  } catch (e) {
    warn('URL.createObjectURL hook failed: ' + e);
  }

  // ===========================================================================
  // Pause attribution: log any page-level pause() call on the shadow (a UA/system
  // interruption bypasses JS pause(), so absence of this line means WebKit paused it).
  // ===========================================================================
  try {
    var mediaProto = window.HTMLMediaElement && HTMLMediaElement.prototype;
    if (mediaProto && typeof mediaProto.pause === 'function' && !mediaProto.pause.__onlyuHandoffWrapped) {
      var origMediaPause = mediaProto.pause;
      var wrappedMediaPause = function () {
        try {
          if (state.shadow && this === state.shadow) {
            var stack = '';
            try { stack = String(new Error().stack || '').replace(/\s+/g, ' ').slice(0, 240); } catch (e) {}
            info('page pause() called on shadow (stack=' + stack + ')');
          }
        } catch (e) {}
        return origMediaPause.apply(this, arguments);
      };
      wrappedMediaPause.__onlyuHandoffWrapped = true;
      mediaProto.pause = wrappedMediaPause;
      info('pause attribution hook installed');
    } else {
      info('pause attribution hook skipped (HTMLMediaElement.pause unavailable)');
    }
  } catch (e) {
    warn('pause attribution hook failed: ' + e);
  }

  // ===========================================================================
  // Hook MediaSource.addSourceBuffer (plain and Managed) + SourceBuffer methods.
  // ===========================================================================

  function hookAddSourceBuffer(Ctor, label) {
    try {
      var proto = Ctor && Ctor.prototype;
      if (!proto || typeof proto.addSourceBuffer !== 'function') { return false; }
      var existing = proto.addSourceBuffer;
      if (existing.__onlyuHandoffWrapped) { return false; }
      var origAdd = existing;
      var wrappedAdd = function (type) {
        var sb = origAdd.apply(this, arguments);
        try { registerSourceBuffer(this, sb, String(type || ''), label); } catch (e) { warn('registerSourceBuffer failed: ' + e); }
        return sb;
      };
      wrappedAdd.__onlyuHandoffWrapped = true;
      proto.addSourceBuffer = wrappedAdd;
      return true;
    } catch (e) {
      warn('addSourceBuffer hook failed (' + label + '): ' + e);
      return false;
    }
  }

  var hookedMS = hookAddSourceBuffer(window.MediaSource, 'MediaSource');
  var hookedMMS = hookAddSourceBuffer(window.ManagedMediaSource, 'ManagedMediaSource');
  info('MSE hooks installed (MediaSource=' + hookedMS + ' ManagedMediaSource=' + hookedMMS +
    (window.MediaSource ? '' : ' MediaSource-missing') +
    (window.ManagedMediaSource ? '' : ' ManagedMediaSource-missing') + ')');

  function registerSourceBuffer(ms, sb, type, label) {
    if (!sb || shadowMediaSources.has(ms)) { return; }
    if (!/^\s*audio\//i.test(type)) { return; }

    var rec = { sb: sb, ms: ms, type: type, mirror: false, appends: 0 };
    var list = recsByMS.get(ms);
    if (!list) { list = []; recsByMS.set(ms, list); }
    list.push(rec);
    var hooked = wrapSourceBufferInstance(sb, rec);
    info('audio SourceBuffer added (' + label + ') type=' + type +
      ' hooks append=' + hooked.appendBuffer + ' remove=' + hooked.remove + ' abort=' + hooked.abort);

    if (state.failed) { return; }
    if (state.activeMS === ms) {
      if (rec.appends === 0) {
        startShadow(rec);
      } else {
        warn('audio SourceBuffer registered after ' + rec.appends + ' appends; missing init segment, not mirroring');
      }
    }
  }

  // Wrap the real SourceBuffer instance directly. On iOS 26 YouTube uses ManagedMediaSource
  // and the global `SourceBuffer` constructor may not be exposed, so prototype patching is
  // not reliable; the object returned by addSourceBuffer is the one guaranteed hook point.
  function wrapSourceBufferInstance(sb, rec) {
    function wrap(name, handler) {
      var orig = null;
      try { orig = sb[name]; } catch (e) { orig = null; }
      if (typeof orig !== 'function') { return false; }
      var wrapped = function () {
        try { handler(rec, arguments); } catch (e) { warn('mirror ' + name + ' hook failed: ' + e); }
        return orig.apply(this, arguments);
      };
      wrapped.__onlyuHandoffWrapped = true;
      try {
        Object.defineProperty(sb, name, { configurable: true, writable: true, value: wrapped });
      } catch (e) {
        try { sb[name] = wrapped; } catch (e2) {}
      }
      try { return sb[name] === wrapped; } catch (e) { return false; }
    }
    return {
      appendBuffer: wrap('appendBuffer', onRealAppendBuffer),
      remove: wrap('remove', onRealRemove),
      abort: wrap('abort', onRealAbort)
    };
  }

  function onRealAppendBuffer(rec, args) {
    if (!rec.mirror || state.failed) { return; }
    var sb = rec.sb;
    rec.appends += 1;
    state.appendOps += 1;
    var bytes = copyBytes(args && args[0]);
    if (!bytes) {
      failMirror('appendBuffer data could not be copied');
      return;
    }
    var op = {
      kind: 'append',
      data: bytes,
      timestampOffset: 0,
      appendWindowStart: 0,
      appendWindowEnd: Infinity,
      mode: 'segments'
    };
    try {
      op.timestampOffset = sb.timestampOffset;
      op.appendWindowStart = sb.appendWindowStart;
      op.appendWindowEnd = sb.appendWindowEnd;
      op.mode = sb.mode || 'segments';
    } catch (e) { /* keep defaults */ }
    enqueue(op);
  }

  function onRealRemove(rec, args) {
    if (!rec.mirror || state.failed) { return; }
    enqueue({ kind: 'remove', start: args && args[0], end: args && args[1] });
  }

  function onRealAbort(rec) {
    if (!rec.mirror || state.failed) { return; }
    enqueue({ kind: 'abort' });
  }

  function enqueue(op) {
    if (state.failed) { return; }
    if (state.queue.length >= MAX_QUEUE_OPS || state.queuedBytes >= MAX_QUEUE_BYTES) {
      failMirror('mirror queue overflow ops=' + state.queue.length + ' bytes=' + state.queuedBytes);
      return;
    }
    if (op.kind === 'append' && op.data) { state.queuedBytes += op.data.byteLength || 0; }
    state.queue.push(op);
    pump();
  }

  // ===========================================================================
  // Video detection / MediaSource activation
  // ===========================================================================

  function isMainVideo(video) {
    if (!video || video.tagName !== 'VIDEO') { return false; }
    try {
      if (video.classList && video.classList.contains('html5-main-video')) { return true; }
      if (video.closest && video.closest('#movie_player, .html5-video-player, ytd-player')) { return true; }
      if (document.querySelector('video.html5-main-video') === video) { return true; }
    } catch (e) { /* ignore */ }
    return false;
  }

  function mainVideo() {
    try {
      return document.querySelector('video.html5-main-video') || document.querySelector('video');
    } catch (e) { return null; }
  }

  function maybeAttach(video) {
    if (state.failed || !isMainVideo(video)) { return; }
    var url = '';
    try { url = video.currentSrc || video.src || ''; } catch (e) { url = ''; }
    if (!url) { return; }
    var entry = mediaSourcesByURL[url];
    if (!entry || entry.shadow) { return; }
    // loadstart/play/playing/emptied all fire for the same video/src; attach once.
    if (state.activeVideo === video && state.activeMS === entry.ms) { return; }
    activateMS(video, entry.ms, 'video src ' + String(url).slice(0, 40));
  }

  function activateMS(video, ms, reason) {
    if (state.activeMS && state.activeMS !== ms) {
      teardownShadow('media source switched');
    }
    state.activeVideo = video;
    state.activeMS = ms;
    bindVideo(video);
    var list = recsByMS.get(ms) || [];
    var audioRec = null;
    for (var i = 0; i < list.length; i++) {
      if (/^\s*audio\//i.test(list[i].type)) { audioRec = list[i]; break; }
    }
    info('activated MediaSource (' + reason + ') audioSB=' + (audioRec ? audioRec.type : 'none'));
    if (audioRec && !state.shadow) {
      if (audioRec.appends === 0) {
        startShadow(audioRec);
      } else {
        warn('MediaSource activated after ' + audioRec.appends + ' audio appends; cannot replay init segment');
      }
    }
  }

  function bindVideo(video) {
    if (!video || boundVideos.has(video)) { return; }
    boundVideos.add(video);

    video.addEventListener('play', function () {
      if (video !== state.activeVideo || state.failed) { return; }
      if (state.inBackground) { return; }
      state.userPaused = false;
      maybeStartShadow('video play');
    });
    video.addEventListener('playing', function () {
      if (video !== state.activeVideo || state.failed) { return; }
      if (state.inBackground) { return; }
      state.userPaused = false;
      maybeStartShadow('video playing');
      trySwap();
    });
    video.addEventListener('pause', function () {
      if (video !== state.activeVideo || state.failed) { return; }
      var now = Date.now();
      state.lastPauseAt = now;
      if (state.inBackground) {
        info((state.pausedVideoForBackground ? 'video paused for background (handoff)' : 'video paused in background (system)') +
          '; shadow untouched paused=' + (state.shadow ? state.shadow.paused : '-'));
        return;
      }
      var recentInteraction = state.lastInteractionAt && (now - state.lastInteractionAt) <= USER_PAUSE_LOOKBACK_MS;
      if (!recentInteraction) {
        info('video paused without recent interaction t=' + secondsText(video.currentTime) +
          ' (system transition?); keeping shadow playing');
        return;
      }
      state.userPaused = true;
      info('video user-paused; pausing shadow');
      if (state.shadow && !state.shadow.paused) {
        try { state.shadow.pause(); } catch (e) {}
      }
    });
    video.addEventListener('seeking', function () {
      if (video !== state.activeVideo || state.failed || state.inBackground) { return; }
      syncShadowToVideo('video seeking', false);
    });
    video.addEventListener('seeked', function () {
      if (video !== state.activeVideo || state.failed || state.inBackground) { return; }
      syncShadowToVideo('video seeked', false);
    });
    video.addEventListener('ratechange', function () {
      if (video !== state.activeVideo || state.failed) { return; }
      if (state.shadow) {
        try { state.shadow.playbackRate = video.playbackRate || 1; } catch (e) {}
      }
    });
    video.addEventListener('volumechange', function () {
      if (video !== state.activeVideo || state.failed) { return; }
      if (state.swapped && !state.settingMute && !video.muted) {
        // YouTube (or its UI) tried to unmute the video while the shadow is audible.
        state.settingMute = true;
        try { video.muted = true; } catch (e) {}
        state.settingMute = false;
        info('video unmute blocked while shadow audible');
        return;
      }
      if (state.shadow) {
        try { state.shadow.volume = audibleVolume(video); } catch (e) {}
      }
    });
    video.addEventListener('ended', function () {
      if (video !== state.activeVideo || state.failed) { return; }
      info('video ended t=' + secondsText(video.currentTime) + ' shadowT=' + (state.shadow ? secondsText(state.shadow.currentTime) : '-'));
    });
  }

  // Document-level capture listeners pick up the main video's src changes and play events.
  // loadstart fires when video.src is assigned (usually before addSourceBuffer), so the
  // audio SourceBuffer is registered while its MediaSource is already marked active.
  var MEDIA_EVENTS = ['loadstart', 'play', 'playing', 'emptied'];
  function onDocumentMediaEvent(event) {
    var target = event && event.target;
    if (!target || target.tagName !== 'VIDEO') { return; }
    try { maybeAttach(target); } catch (e) { warn('media event attach failed: ' + e); }
  }
  for (var m = 0; m < MEDIA_EVENTS.length; m++) {
    try { document.addEventListener(MEDIA_EVENTS[m], onDocumentMediaEvent, true); } catch (e) {}
  }

  // Track in-page interactions for the user-pause heuristic.
  var INTERACTION_EVENTS = ['touchstart', 'pointerdown', 'mousedown', 'click', 'keydown'];
  function noteInteraction() { state.lastInteractionAt = Date.now(); }
  for (var n = 0; n < INTERACTION_EVENTS.length; n++) {
    try { document.addEventListener(INTERACTION_EVENTS[n], noteInteraction, true); } catch (e) {}
  }

  // ===========================================================================
  // Shadow <audio> element + mirrored MediaSource
  // ===========================================================================

  function startShadow(rec) {
    if (state.failed) { return; }
    if (state.shadow) { teardownShadow('starting new shadow'); }
    rec.mirror = true;
    state.realSB = rec.sb;
    state.shadowRec = rec;

    var audio = document.createElement('audio');
    audio.id = 'onlyu-audio-spike';
    audio.preload = 'auto';
    audio.muted = true;
    try { audio.style.display = 'none'; } catch (e) {}
    try { audio.disableRemotePlayback = true; } catch (e) {}

    var MS = window.MediaSource || window.ManagedMediaSource;
    if (!MS) { failMirror('no MediaSource constructor for shadow'); return; }
    var sms = new MS();
    shadowMediaSources.add(sms);
    state.shadow = audio;
    state.shadowMS = sms;
    state.shadowSB = null;
    state.shadowOpen = false;
    state.queue = [];
    state.queuedBytes = 0;
    state.appending = false;

    audio.addEventListener('playing', onShadowPlaying);
    audio.addEventListener('pause', onShadowPause);
    audio.addEventListener('ended', onShadowEnded);
    audio.addEventListener('error', function () { failMirror('shadow audio error event'); });
    audio.addEventListener('canplay', function () { maybeStartShadow('shadow canplay'); });
    audio.addEventListener('waiting', function () {
      info('shadow waiting t=' + secondsText(audio.currentTime) + ' readyState=' + audio.readyState);
    });
    audio.addEventListener('volumechange', function () {
      if (!state.failed && state.shadow === audio) {
        info('shadow volumechange ' + shadowStateText());
      }
    });

    sms.addEventListener('sourceopen', function () {
      if (state.shadowMS !== sms || state.failed) { return; }
      try {
        state.shadowSB = sms.addSourceBuffer(rec.type);
        state.shadowOpen = true;
        state.shadowSB.addEventListener('updateend', onShadowUpdateEnd);
        state.shadowSB.addEventListener('error', function () { failMirror('shadow SourceBuffer error event'); });
        info('shadow sourceopen; SourceBuffer created type=' + rec.type + ' queued=' + state.queue.length);
        pump();
        maybeStartShadow('shadow sourceopen');
      } catch (e) {
        failMirror('shadow addSourceBuffer failed: ' + e);
      }
    });
    sms.addEventListener('sourceclose', function () {
      if (state.shadowMS === sms && !state.failed) {
        info('shadow sourceclose');
      }
    });

    try {
      (document.body || document.documentElement).appendChild(audio);
      audio.src = URL.createObjectURL(sms);
      info('shadow created type=' + rec.type + ' videoT=' + secondsText(state.activeVideo ? state.activeVideo.currentTime : NaN));
      startTick();
    } catch (e) {
      failMirror('shadow setup failed: ' + e);
    }
  }

  function pump() {
    if (state.failed || !state.shadowSB || state.shadowOpen === false || state.appending) { return; }
    if (state.queue.length === 0) { maybeStartShadow('queue drained'); return; }
    var op = state.queue.shift();
    if (op.kind === 'append' && op.data) { state.queuedBytes = Math.max(0, state.queuedBytes - (op.data.byteLength || 0)); }
    try {
      if (op.kind === 'append') {
        setIfChanged(state.shadowSB, 'timestampOffset', op.timestampOffset);
        setIfChanged(state.shadowSB, 'appendWindowStart', op.appendWindowStart);
        setIfChanged(state.shadowSB, 'appendWindowEnd', op.appendWindowEnd);
        if (op.mode) { setIfChanged(state.shadowSB, 'mode', op.mode); }
        state.appending = true;
        state.mirroredOps += 1;
        state.shadowSB.appendBuffer(op.data);
        op.data = null;
        if (state.mirroredOps <= 3 || state.mirroredOps % 100 === 0) {
          info('mirrored append#' + state.mirroredOps + ' queued=' + state.queue.length +
            ' mirroredBytes=' + state.queuedBytes);
        }
      } else if (op.kind === 'remove') {
        state.appending = true;
        state.shadowSB.remove(op.start, op.end);
      } else if (op.kind === 'abort') {
        state.queue.length = 0;
        state.queuedBytes = 0;
        state.appending = false;
        try { state.shadowSB.abort(); } catch (e) {}
        info('mirrored abort');
      }
    } catch (e) {
      state.appending = false;
      failMirror('mirrored ' + op.kind + ' threw: ' + e);
    }
  }

  function setIfChanged(sb, prop, value) {
    try {
      if (value === undefined) { return; }
      if (prop === 'appendWindowEnd' && value === Infinity) { return; }
      if (sb[prop] !== value) { sb[prop] = value; }
    } catch (e) { /* some combinations are not settable while segments are queued */ }
  }

  function onShadowUpdateEnd() {
    state.appending = false;
    pump();
  }

  // ===========================================================================
  // Playback sync
  // ===========================================================================

  function maybeStartShadow(source) {
    if (state.failed || !state.shadow || !state.activeVideo) { return; }
    var video = state.activeVideo;
    var shadow = state.shadow;
    if (shadow.ended || shadow.paused === false) { trySwap(); return; }
    if (video.paused || video.ended || state.inBackground) { return; }
    if (typeof shadow.readyState === 'number' && shadow.readyState < 2) { return; }
    if (!state.shadowStarted) {
      try {
        shadow.playbackRate = video.playbackRate || 1;
        if (shadow.readyState >= 1 && isFinite(video.currentTime) &&
            Math.abs(shadow.currentTime - video.currentTime) > SYNC_DEADBAND_SECONDS) {
          shadow.currentTime = video.currentTime;
        }
        info('starting shadow play (' + source + ') videoT=' + secondsText(video.currentTime) +
          ' shadowT=' + secondsText(shadow.currentTime) + ' readyState=' + shadow.readyState);
      } catch (e) {
        warn('shadow pre-play sync failed: ' + e);
      }
    }
    try {
      var promise = shadow.play();
      if (promise && typeof promise.then === 'function') {
        promise.then(function () {
          if (state.failed || state.shadow !== shadow) { return; }
          info('shadow.play resolved t=' + secondsText(shadow.currentTime));
          trySwap();
        }, function (error) {
          var now = Date.now();
          if (now - state.lastPlayErrorAt > 2000) {
            state.lastPlayErrorAt = now;
            warn('shadow play rejected (' + ((error && error.name) || 'Error') + ' ' +
              ((error && error.message) || '') + ')');
          }
        });
      }
    } catch (e) {
      warn('shadow play threw: ' + e);
    }
  }

  function onShadowPlaying() {
    if (state.failed || !state.shadow) { return; }
    state.shadowStarted = true;
    info('shadow PLAYING t=' + secondsText(state.shadow.currentTime) +
      ' videoT=' + secondsText(state.activeVideo ? state.activeVideo.currentTime : NaN) +
      ' bg=' + (state.inBackground ? '1' : '0') + ' ' + shadowStateText());
    trySwap();
  }

  function onShadowPause() {
    if (state.failed || !state.shadow) { return; }
    info('shadow PAUSED t=' + secondsText(state.shadow.currentTime) + ' bg=' + (state.inBackground ? '1' : '0') +
      ' userPaused=' + (state.userPaused ? '1' : '0') + ' failed=' + (state.failed ? '1' : '0') +
      ' ' + shadowStateText());
  }

  function onShadowEnded() {
    if (state.failed || !state.shadow) { return; }
    info('shadow ENDED t=' + secondsText(state.shadow.currentTime) + ' bg=' + (state.inBackground ? '1' : '0'));
  }

  function syncShadowToVideo(reason, logIt) {
    var video = state.activeVideo;
    var shadow = state.shadow;
    if (!video || !shadow || state.failed || state.inBackground) { return; }
    try {
      if (shadow.readyState >= 1 && isFinite(video.currentTime)) {
        shadow.playbackRate = video.playbackRate || 1;
        var delta = shadow.currentTime - video.currentTime;
        if (Math.abs(delta) > SYNC_DEADBAND_SECONDS) {
          shadow.currentTime = video.currentTime;
          if (logIt) {
            var now = Date.now();
            if (now - state.lastResyncLogAt > 1000) {
              state.lastResyncLogAt = now;
              info('resynced shadow to video (' + reason + ') delta=' + Math.round(delta * 1000) + 'ms');
            }
          }
        }
      }
    } catch (e) {
      warn('syncShadowToVideo failed: ' + e);
    }
  }

  function trySwap() {
    if (state.failed || state.swapped || state.inBackground) { return; }
    var video = state.activeVideo;
    var shadow = state.shadow;
    if (!video || !shadow || !state.shadowStarted || shadow.paused || shadow.ended) { return; }
    if (video.paused || video.ended) { return; }
    var drift = shadow.currentTime - video.currentTime;
    if (Math.abs(drift) > INITIAL_SWAP_SECONDS) {
      syncShadowToVideo('initial drift ' + Math.round(drift * 1000) + 'ms', true);
      return;
    }
    state.savedMuted = !!video.muted;
    var videoVolumeBefore = video.volume;
    var shadowVolume = audibleVolume(video);
    state.settingMute = true;
    try { video.muted = true; } catch (e) {}
    state.settingMute = false;
    try {
      shadow.volume = shadowVolume;
      shadow.muted = false;
    } catch (e) {}
    state.swapped = true;
    info('SWAPPED audio from shadow; video muted; drift=' + Math.round(drift * 1000) + 'ms' +
      ' videoVol=' + videoVolumeBefore + ' shadowVol=' + shadowVolume + ' ' + shadowStateText());
  }

  function startTick() {
    if (tickTimer !== null) { return; }
    tickTimer = setInterval(tick, TICK_MS);
  }
  function stopTick() {
    if (tickTimer !== null) {
      try { clearInterval(tickTimer); } catch (e) {}
      tickTimer = null;
    }
  }

  function tick() {
    if (state.failed) { return; }
    var video = state.activeVideo;
    var shadow = state.shadow;
    if (!video || !shadow) { return; }
    var now = Date.now();

    if (state.inBackground) {
      // Shadow is expected to keep running untouched; never pause it from here.
      if (now - state.lastLogAt >= LOG_EVERY_MS) {
        state.lastLogAt = now;
        info('tick bg=1 shadowPaused=' + shadow.paused + ' shadowT=' + secondsText(shadow.currentTime) +
          ' ended=' + shadow.ended + ' videoPaused=' + video.paused +
          ' videoT=' + secondsText(video.currentTime) + ' mirrored=' + state.mirroredOps +
          ' queued=' + state.queue.length + ' ' + shadowStateText());
      }
      return;
    }

    if (state.swapped) {
      if (!video.paused && !video.ended && !video.seeking) {
        if (shadow.paused && !shadow.ended) { maybeStartShadow('tick'); }
        else if (!shadow.ended) {
          var drift = shadow.currentTime - video.currentTime;
          if (Math.abs(drift) > DRIFT_RESYNC_SECONDS) {
            syncShadowToVideo('drift ' + Math.round(drift * 1000) + 'ms', true);
          }
        }
      } else if (state.userPaused && !shadow.paused) {
        try { shadow.pause(); } catch (e) {}
      }
    } else if (!video.paused && !video.ended) {
      maybeStartShadow('tick pre-swap');
      trySwap();
    }

    if (now - state.lastLogAt >= LOG_EVERY_MS) {
      state.lastLogAt = now;
      var driftMs = Math.round((shadow.currentTime - video.currentTime) * 1000);
      info('tick bg=0 swapped=' + (state.swapped ? '1' : '0') + ' videoPaused=' + video.paused +
        ' videoT=' + secondsText(video.currentTime) + ' shadowPaused=' + shadow.paused +
        ' shadowT=' + secondsText(shadow.currentTime) + ' drift=' + driftMs + 'ms' +
        ' rate=' + (video.playbackRate || 1) + ' mirrored=' + state.mirroredOps +
        ' queued=' + state.queue.length);
    }
  }

  // ===========================================================================
  // Background hooks (called by background.js on leave/enter foreground)
  // ===========================================================================

  api.onLeaveForeground = function (wasPlaying) {
    if (state.failed) { return; }
    state.inBackground = true;
    state.lastLogAt = 0; // log the first background tick promptly
    var video = state.activeVideo;
    var shadow = state.shadow;
    var pausedVideo = false;
    // Stop the (muted) video element ourselves so that, if the shadow survives, only the
    // audio element is playing when WebKit handles the background transition.
    if (state.swapped && video && !video.paused) {
      state.pausedVideoForBackground = true;
      try { video.pause(); pausedVideo = true; } catch (e) { warn('leave video.pause failed: ' + e); }
      state.pausedVideoForBackground = false;
    }
    info('hook LEAVE wasPlaying=' + String(!!wasPlaying) + ' swapped=' + (state.swapped ? '1' : '0') +
      ' pausedVideoByHandoff=' + (pausedVideo ? '1' : '0') +
      ' shadowPaused=' + (shadow ? String(shadow.paused) : '-') +
      ' shadowT=' + (shadow ? secondsText(shadow.currentTime) : '-') +
      ' videoPaused=' + (video ? String(video.paused) : '-') +
      ' videoT=' + (video ? secondsText(video.currentTime) : '-') +
      ' ' + shadowStateText());
  };

  api.onEnterForeground = function (wasPlaying) {
    if (state.failed) { return; }
    state.inBackground = false;
    state.lastLogAt = 0; // log the first foreground tick promptly
    var video = state.activeVideo;
    var shadow = state.shadow;
    if (!video || !shadow) {
      info('hook ENTER (no shadow) wasPlaying=' + String(!!wasPlaying));
      return;
    }
    var shadowWasPaused = shadow.paused;
    var videoWasPaused = video.paused;
    var shadowT = shadow.currentTime;
    try {
      if (isFinite(shadowT)) {
        var target = shadowT;
        if (isFinite(video.duration) && video.duration > 0) {
          target = Math.min(target, Math.max(0, video.duration - 0.05));
        }
        if (Math.abs(video.currentTime - target) > 0.05) { video.currentTime = target; }
      }
    } catch (e) {
      warn('enter resync seek failed: ' + e);
    }
    if (!shadowWasPaused && !shadow.ended) {
      if (videoWasPaused) {
        try {
          var promise = video.play();
          if (promise && typeof promise.then === 'function') {
            promise.then(function () { info('hook ENTER video.play resolved t=' + secondsText(video.currentTime)); },
              function (error) { warn('hook ENTER video.play rejected (' + ((error && error.message) || error) + ')'); });
          }
        } catch (e) { warn('hook ENTER video.play threw: ' + e); }
      }
    } else if (shadowWasPaused) {
      try { if (!video.paused) { video.pause(); } } catch (e) {}
    }
    info('hook ENTER wasPlaying=' + String(!!wasPlaying) + ' shadowWasPaused=' + shadowWasPaused +
      ' videoWasPaused=' + videoWasPaused + ' resyncedT=' + secondsText(shadowT));
  };

  // ===========================================================================
  // Teardown / fail-safe
  // ===========================================================================

  function restoreVideoAudio() {
    var video = state.activeVideo;
    if (!video) { return; }
    if (state.swapped) {
      state.settingMute = true;
      try { video.muted = state.savedMuted; } catch (e) {}
      state.settingMute = false;
    }
  }

  function teardownShadow(reason) {
    stopTick();
    var shadow = state.shadow;
    state.queue = [];
    state.queuedBytes = 0;
    state.appending = false;
    state.shadowOpen = false;
    restoreVideoAudio();
    if (shadow) {
      try { shadow.pause(); } catch (e) {}
      try { shadow.removeAttribute('src'); } catch (e) {}
      try { if (typeof shadow.load === 'function') { shadow.load(); } } catch (e) {}
      try { if (shadow.parentNode && shadow.parentNode.removeChild) { shadow.parentNode.removeChild(shadow); } } catch (e) {}
    }
    if (state.shadowRec) { state.shadowRec.mirror = false; }
    state.shadow = null;
    state.shadowRec = null;
    state.shadowMS = null;
    state.shadowSB = null;
    state.shadowStarted = false;
    state.swapped = false;
    state.savedMuted = false;
    state.userPaused = false;
    if (reason) { info('shadow torn down: ' + reason); }
  }

  function failMirror(reason) {
    if (state.failed) { return; }
    state.failed = true;
    warn('FAIL: ' + reason + '; restoring video audio');
    teardownShadow(null);
  }

  api.active = function () { return state.swapped && !state.failed; };
  api.isPlaying = function () {
    return !!(state.shadow && !state.shadow.paused && !state.shadow.ended && !state.failed);
  };
  api.disable = function () { failMirror('disabled'); };
  api.status = function () {
    var video = state.activeVideo;
    var shadow = state.shadow;
    return {
      version: VERSION,
      spike: true,
      failed: state.failed,
      swapped: state.swapped,
      inBackground: state.inBackground,
      shadowStarted: state.shadowStarted,
      hasShadow: !!shadow,
      shadowPaused: shadow ? shadow.paused : null,
      shadowTime: shadow ? shadow.currentTime : null,
      shadowReadyState: shadow ? shadow.readyState : null,
      videoPaused: video ? video.paused : null,
      videoTime: video ? video.currentTime : null,
      videoMuted: video ? video.muted : null,
      audioSBType: state.shadowRec ? state.shadowRec.type : null,
      mirroredOps: state.mirroredOps,
      appendOps: state.appendOps,
      queued: state.queue.length
    };
  };
})();
