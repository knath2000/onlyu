// Onlyu — native-audio.js (FEASIBILITY SPIKE: native AVPlayer audio handoff)
// Injection: document start, top frame (watch web view only).
//
// What this spike tests:
//   1. Can we capture YouTube's player response and find a directly playable audio-only
//      stream URL (preferably audio/mp4 / AAC) for the current video?
//   2. Can a muted native AVPlayer (NativeAudioHandoff.swift) be kept in sync with the web
//      video in the foreground, then unmute at willResignActive so audio continues under
//      lock / app switch with no WebKit interruption, and hand back on return?
//
// Page side:
//   - wraps fetch (outermost around adblock's hook), XHR and ytInitialPlayerResponse to
//     inspect youtubei/v1/player JSON for streamingData.adaptiveFormats;
//   - logs every audio format candidate and posts the chosen direct URL as a bridge
//     `nativeAudio` candidate message;
//   - sends throttled playback state (time/playing/rate/ended) so native can follow it;
//   - exposes window.__onlyuNativeAudio plus a __onlyuHandoff shim so background.js's
//     existing resume hack stands down while the native player is prepared.
//
// This spike intentionally does NOT handle background auto-advance, seeks while
// backgrounded, or live streams. If no direct URL is found, or the native player fails,
// native calls setPrepared(false) and the old web background behavior stays in control.
(function () {
  'use strict';

  var VERSION = '0.2.9-spike';

  // Rests while this web view is covered (page-idle.js).
  function every(fn, ms) {
    var page = window.__onlyuPage;
    if (page && typeof page.every === 'function') { page.every(fn, ms); } else { setInterval(fn, ms); }
  }

  var SCRIPT = 'native-audio';
  // Kill switch for isolating audio-session interference: launch with
  // ONLYU_DISABLE_NATIVE_AUDIO=1 (native injects window.__onlyuDisableNativeAudio).
  var SPIKE_ENABLED = !window.__onlyuDisableNativeAudio;

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }
  function info(message) { log('info', 'native: ' + message); }
  function warn(message) { log('warn', 'native: ' + message); }

  if (window.__onlyuNativeAudio) { return; }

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

  var api = window.__onlyuNativeAudio = {
    version: VERSION,
    spike: true,
    active: function () { return false; },
    status: function () { return { version: VERSION, passive: true }; },
    setPrepared: function () {},
    handoffReturn: function () {},
    statusUpdate: function () {}
  };
  window.__onlyuHandoff = {
    version: VERSION,
    nativeAudio: true,
    active: function () { return false; },
    isPlaying: function () { return false; },
    onLeaveForeground: function () {},
    onEnterForeground: function () {}
  };

  if (!SPIKE_ENABLED || !onYouTubeHost() || !isTopFrame || !isWatchSurface) {
    post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
    return;
  }

  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });

  var SYNC_INTERVAL_MS = 500;
  var SYNC_LOG_EVERY_MS = 3000;
  var state = {
    prepared: false,
    handoffActive: false,
    handoffPending: false,
    handoffConfirmed: false,
    lastWebPlaying: false,
    lastWebEnded: false,
    lastWebTime: 0,
    lastWebRate: 1,
    lastVideoId: '',
    candidateVideoId: '',
    candidatePostedVideoId: '',
    // Video ID of a direct audio candidate that native found itself (alternate InnerTube
    // client probe when the page response was SABR-only/direct-URL-less). Native confirms it
    // through the `nativeCandidate` bridge API so `hasCandidate` does not require the page to
    // have posted the URL itself (build 39).
    nativeCandidateVideoId: '',
    preparedVideoId: '',
    // Build 41: leaving the foreground with a candidate whose native AVPlayerItem is not ready
    // yet must NOT pause/mute the web video (native is still silent). Remember the intent and
    // yield only when native reports prepared=true; if it never becomes ready nothing stops.
    pendingYieldVideoId: '',
    pendingYieldWasPlaying: false,
    altRequestedVideoId: '',
    lastCandidateKey: '',
    lastPageFormats: null,
    lastSyncAt: 0,
    lastSentKey: '',
    lastVideo: null,
    lastInitialScanAt: 0,
    earlyUnmuteAt: 0,
    earlyUnmuteVideoId: '',
    earlyGuardUsedVideoId: '',
    // Handoff yield state (v0.2.0): the page pauses + mutes the web video itself and reports
    // the exact media time before native unmutes its AVPlayer (no overlap / echo), then
    // restores the mute state on handoffReturn.
    preHandoffMuted: false,
    pausedByHandoff: false,
    yieldedVideo: null,
    yieldedVideoId: ''
  };

  var handoffAckTimer = null;
  var HANDOFF_ACK_TIMEOUT_MS = 700;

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

  function secondsText(value) {
    return (typeof value === 'number' && isFinite(value)) ? value.toFixed(2) : '-';
  }

  // ===========================================================================
  // Player response capture + audio format extraction
  // ===========================================================================

  function audioFormatSummary(formats) {
    var parts = [];
    for (var i = 0; i < formats.length && i < 8; i++) {
      var f = formats[i];
      parts.push(String(f.itag) + ':' + String(f.mimeType || '').split(';')[0] +
        ':' + String(f.bitrate) + ':url=' + (f.hasUrl ? '1' : '0') +
        ':sig=' + (f.hasSig ? '1' : '0') + ':n=' + (f.hasN ? '1' : '0'));
    }
    return parts.join(', ');
  }

  function extractAudioFormats(response) {
    var streaming = response && response.streamingData;
    if (!streaming) { return null; }
    var adaptive = streaming.adaptiveFormats || [];
    var audio = [];
    for (var i = 0; i < adaptive.length; i++) {
      var format = adaptive[i];
      var mime = String(format.mimeType || '');
      if (!/^audio\//i.test(mime)) { continue; }
      var url = String(format.url || '');
      var sig = String(format.signatureCipher || '');
      var hasN = /[?&]n=/.test(url) || /[?&]n=/.test(sig);
      audio.push({
        raw: format,
        itag: format.itag || 0,
        mimeType: mime,
        bitrate: format.bitrate || 0,
        hasUrl: !!url,
        hasSig: !!sig && !url,
        hasN: hasN,
        url: url
      });
    }
    return { audio: audio, serverAbr: !!streaming.serverAbrStreamingUrl };
  }

  function pickAudioCandidate(audio) {
    function pickDirect(mimePrefix) {
      var best = null;
      for (var i = 0; i < audio.length; i++) {
        var f = audio[i];
        if (!f.hasUrl || !f.url) { continue; }
        if (mimePrefix && f.mimeType.toLowerCase().indexOf(mimePrefix) !== 0) { continue; }
        // Prefer efficient speech/audio bitrates; avoid very high bitrate streams that buffer slower.
        var preferred = f.bitrate > 0 && f.bitrate <= 160000;
        if (!best) { best = f; continue; }
        var bestPreferred = best.bitrate > 0 && best.bitrate <= 160000;
        if (preferred && !bestPreferred) { best = f; }
        else if (preferred === bestPreferred && f.bitrate > best.bitrate) { best = f; }
      }
      return best;
    }
    return pickDirect('audio/mp4') || pickDirect('audio/webm') || pickDirect('');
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

  function requestAlternatePlayer(videoId) {
    if (!videoId || state.altRequestedVideoId === videoId) { return; }
    state.altRequestedVideoId = videoId;
    var context = ytcfgGet('INNERTUBE_CONTEXT') || {};
    var client = context.client || {};
    var visitorData = String(client.visitorData || ytcfgGet('VISITOR_DATA') || '');
    var hl = String(client.hl || ytcfgGet('HL') || '');
    var gl = String(client.gl || ytcfgGet('GL') || '');
    var apiKey = String(ytcfgGet('INNERTUBE_API_KEY') || '');
    var clientVersion = String(ytcfgGet('INNERTUBE_CLIENT_VERSION') || client.clientVersion || '');
    post({
      type: 'nativeAudio',
      action: 'altRequest',
      videoId: videoId,
      apiKey: apiKey,
      clientVersion: clientVersion,
      visitorData: visitorData,
      hl: hl,
      gl: gl,
      userAgent: String(navigator.userAgent || '')
    });
    info('altRequest posted video=' + videoId + ' pageKey=' + (apiKey ? '1' : '0') +
      ' visitor=' + (visitorData ? '1' : '0') + ' hl=' + hl + ' gl=' + gl);
  }

  // Phase 0.1: capture ALL formats in the page's own successful player response (the page
  // has YouTube's real session/token context, unlike our anonymous alternate-client calls).
  // Exposed to native-video.js via window.__onlyuPageFormats so the native spike can use
  // direct page URLs if YouTube provides them, and log audio/video/SABR availability.
  function summarizePageFormats(response, source) {
    try {
      var streaming = (response && response.streamingData) || {};
      var adaptive = Array.isArray(streaming.adaptiveFormats) ? streaming.adaptiveFormats : [];
      var progressive = Array.isArray(streaming.formats) ? streaming.formats : [];
      var details = (response && response.videoDetails) || {};
      var audio = [];
      var videoAvc = [];
      var muxed = [];
      var videoOther = 0;
      var audioOther = 0;
      var all = adaptive.concat(progressive);
      for (var i = 0; i < all.length; i++) {
        var raw = all[i] || {};
        var mime = String(raw.mimeType || '');
        var lower = mime.toLowerCase();
        var codecsMatch = /codecs\s*=\s*"?([^";]+)"?/i.exec(mime);
        var codecs = codecsMatch ? String(codecsMatch[1] || '') : '';
        var url = String(raw.url || '');
        var cipher = String(raw.signatureCipher || raw.cipher || '');
        var hasN = /[?&]n=/.test(url) || /[?&]n=/.test(cipher);
        var hasAudioCodec = /mp4a|opus|vorbis/i.test(lower);
        var kind = '';
        if (/^audio\//i.test(lower)) {
          if (lower.indexOf('audio/mp4') === 0) { kind = 'audio-mp4'; }
          else { kind = 'audio-other'; audioOther++; }
        } else if (/^video\//i.test(lower)) {
          if (hasAudioCodec) { kind = 'muxed'; }
          else if (lower.indexOf('video/mp4') === 0 && codecs.toLowerCase().indexOf('avc1') !== -1) { kind = 'video-avc1'; }
          else { kind = 'video-other'; videoOther++; }
        } else { continue; }
        var entry = {
          itag: Number(raw.itag) || 0,
          mimeType: mime,
          codecs: codecs,
          bitrate: Number(raw.bitrate) || 0,
          width: Number(raw.width) || 0,
          height: Number(raw.height) || 0,
          fps: Number(raw.fps) || 0,
          qualityLabel: String(raw.qualityLabel || ''),
          url: url,
          signatureCipher: cipher,
          hasN: hasN,
          kind: kind
        };
        if (kind === 'audio-mp4') { audio.push(entry); }
        else if (kind === 'video-avc1') { videoAvc.push(entry); }
        else if (kind === 'muxed') { muxed.push(entry); }
      }
      var abrUrl = String(streaming.serverAbrStreamingUrl || '');
      var abrHost = '';
      try { if (abrUrl) { abrHost = new URL(abrUrl, location.href).hostname; } } catch (e) { abrHost = ''; }
      function directCount(list) {
        var n = 0;
        for (var j = 0; j < list.length; j++) { if (list[j].url && !list[j].signatureCipher) { n++; } }
        return n;
      }
      return {
        found: true,
        source: String(source || '?'),
        videoId: String(details.videoId || videoIdFromLocation() || ''),
        title: String(details.title || ''),
        author: String(details.author || ''),
        lengthSeconds: Number(details.lengthSeconds) || 0,
        isLive: !!details.isLiveContent,
        serverAbr: !!abrUrl,
        serverAbrHost: abrHost,
        adaptiveCount: adaptive.length,
        progressiveCount: progressive.length,
        audioCount: audio.length,
        videoAvcCount: videoAvc.length,
        muxedCount: muxed.length,
        videoOtherCount: videoOther,
        audioOtherCount: audioOther,
        directAudio: directCount(audio),
        directVideoAvc: directCount(videoAvc),
        directMuxed: directCount(muxed),
        audio: audio,
        videoAvc: videoAvc,
        muxed: muxed
      };
    } catch (e) {
      return { found: false, error: String(e) };
    }
  }

  function summarizeFormatsText(formats, max) {
    var parts = [];
    for (var i = 0; i < formats.length && i < (max || 6); i++) {
      var f = formats[i];
      parts.push(String(f.itag) + ':' + String(f.mimeType || '').split(';')[0] +
        ':' + String(f.codecs || '') + ':' + String(f.bitrate || 0) +
        ':' + String(f.width || 0) + 'x' + String(f.height || 0) +
        ':url=' + (f.url ? '1' : '0') + ':sig=' + (f.signatureCipher ? '1' : '0') +
        ':n=' + (f.hasN ? '1' : '0'));
    }
    return parts.join(', ');
  }

  function inspectPlayerResponse(response, source) {
    try {
      if (!response || typeof response !== 'object' || !response.streamingData) { return; }
      var details = response.videoDetails || {};
      var videoId = String(details.videoId || videoIdFromLocation());
      if (!videoId) { return; }
      var extracted = extractAudioFormats(response);
      if (!extracted) { return; }
      var audio = extracted.audio;
      var pageFormats = summarizePageFormats(response, source);
      state.lastPageFormats = pageFormats;
      try { window.__onlyuPageFormats = pageFormats; } catch (e) { /* ignore */ }
      info('page formats video=' + videoId + ' via=' + source +
        ' adaptive=' + pageFormats.adaptiveCount + ' progressive=' + pageFormats.progressiveCount +
        ' serverAbr=' + (pageFormats.serverAbr ? '1' : '0') +
        ' abrHost=' + (pageFormats.serverAbrHost || '-') +
        ' audioMp4=' + pageFormats.audioCount + '(direct ' + pageFormats.directAudio + ')' +
        ' videoAvc=' + pageFormats.videoAvcCount + '(direct ' + pageFormats.directVideoAvc + ')' +
        ' muxed=' + pageFormats.muxedCount + '(direct ' + pageFormats.directMuxed + ')' +
        ' videoOther=' + pageFormats.videoOtherCount +
        ' audioSum=[' + summarizeFormatsText(pageFormats.audio) + ']' +
        ' videoSum=[' + summarizeFormatsText(pageFormats.videoAvc) + ']' +
        ' muxedSum=[' + summarizeFormatsText(pageFormats.muxed) + ']');
      var key = videoId + '|' + audio.length + '|' + String(response.streamingData.serverAbrStreamingUrl ? 1 : 0);
      // Include the chosen format identity so a refetched response with a new URL is noticed.
      var chosen = pickAudioCandidate(audio);
      if (chosen) { key += '|' + chosen.itag + '|' + chosen.url.length + '|' + chosen.url.slice(-12); }
      if (key === state.lastCandidateKey) { return; }
      state.lastCandidateKey = key;
      state.candidateVideoId = videoId;
      info('formats video=' + videoId + ' via=' + source + ' audioCount=' + audio.length +
        ' serverAbr=' + (extracted.serverAbr ? '1' : '0') + ' [' + audioFormatSummary(audio) + ']');

      if (!chosen) {
        warn('no direct audio URL for video=' + videoId + ' (signatureCipher/SABR-only?)');
        state.lastVideoId = videoId;
        requestAlternatePlayer(videoId);
        return;
      }
      state.lastVideoId = videoId;
      state.candidatePostedVideoId = videoId;
      post({
        type: 'nativeAudio',
        action: 'candidate',
        videoId: videoId,
        url: chosen.url,
        mimeType: chosen.mimeType,
        itag: chosen.itag,
        bitrate: chosen.bitrate,
        duration: Number(details.lengthSeconds) || 0,
        title: String(details.title || ''),
        channel: String(details.author || ''),
        userAgent: String(navigator.userAgent || ''),
        hasN: chosen.hasN
      });
      info('candidate posted video=' + videoId + ' itag=' + chosen.itag +
        ' mime=' + chosen.mimeType.split(';')[0] + ' bitrate=' + chosen.bitrate +
        ' n=' + (chosen.hasN ? '1' : '0'));
    } catch (e) {
      warn('inspectPlayerResponse failed: ' + e);
    }
  }

  function scanInitialResponse(source) {
    try {
      if (window.ytInitialPlayerResponse) {
        inspectPlayerResponse(window.ytInitialPlayerResponse, source || 'ytInitial');
      }
    } catch (e) { /* ignore */ }
  }

  function hookFetch() {
    try {
      var origFetch = window.fetch;
      if (typeof origFetch !== 'function' || origFetch.__onlyuNativeWrapped) { return; }
      var wrappedFetch = function (input, init) {
        var requestURL = '';
        try {
          requestURL = typeof input === 'string' ? input : String((input && input.url) || '');
        } catch (e) { requestURL = ''; }
        var promise = origFetch.apply(this, arguments);
        if (/youtubei\/v1\/player/.test(requestURL)) {
          try {
            promise = promise.then(function (response) {
              try {
                if (response && typeof response.clone === 'function') {
                  response.clone().json().then(function (json) {
                    inspectPlayerResponse(json, 'fetch');
                  }, function () {});
                }
              } catch (e) { /* ignore */ }
              return response;
            });
          } catch (e) { /* ignore */ }
        }
        return promise;
      };
      wrappedFetch.__onlyuNativeWrapped = true;
      window.fetch = wrappedFetch;
      info('fetch hook installed');
    } catch (e) {
      warn('fetch hook failed: ' + e);
    }
  }

  function hookXHR() {
    try {
      if (!window.XMLHttpRequest || !XMLHttpRequest.prototype) { return; }
      var proto = XMLHttpRequest.prototype;
      if (proto.open.__onlyuNativeWrapped) { return; }
      var origOpen = proto.open;
      var origSend = proto.send;
      var wrappedOpen = function (method, url) {
        try { this.__onlyuNativeURL = String(url || ''); } catch (e) {}
        return origOpen.apply(this, arguments);
      };
      wrappedOpen.__onlyuNativeWrapped = true;
      var wrappedSend = function () {
        var xhr = this;
        try {
          if (/youtubei\/v1\/player/.test(xhr.__onlyuNativeURL || '')) {
            xhr.addEventListener('load', function () {
              try {
                if (xhr.responseType === '' || xhr.responseType === 'text') {
                  inspectPlayerResponse(JSON.parse(xhr.responseText), 'xhr');
                } else if (xhr.responseType === 'json' && xhr.response) {
                  inspectPlayerResponse(xhr.response, 'xhr-json');
                }
              } catch (e) { /* ignore */ }
            });
          }
        } catch (e) { /* ignore */ }
        return origSend.apply(this, arguments);
      };
      proto.open = wrappedOpen;
      proto.send = wrappedSend;
      info('xhr hook installed');
    } catch (e) {
      warn('xhr hook failed: ' + e);
    }
  }

  function hookInitialPlayerResponse() {
    try {
      var descriptor = Object.getOwnPropertyDescriptor(window, 'ytInitialPlayerResponse');
      if (descriptor && descriptor.configurable === false) { return false; }
      var currentValue = window.ytInitialPlayerResponse;
      var previousGetter = descriptor && descriptor.get;
      var previousSetter = descriptor && descriptor.set;
      // If the property does not exist yet at document start, install our own accessor so
      // the inline assignment is still captured (adblock.js normally installs one first).
      Object.defineProperty(window, 'ytInitialPlayerResponse', {
        configurable: true,
        enumerable: descriptor ? descriptor.enumerable : true,
        get: function () {
          return previousGetter ? previousGetter.call(window) : currentValue;
        },
        set: function (value) {
          if (previousSetter) { previousSetter.call(window, value); } else { currentValue = value; }
          try { inspectPlayerResponse(value, 'ytInitial-set'); } catch (e) {}
        }
      });
      info('ytInitialPlayerResponse setter hooked');
      return true;
    } catch (e) {
      warn('ytInitialPlayerResponse hook failed: ' + e);
      return false;
    }
  }

  hookFetch();
  hookXHR();
  hookInitialPlayerResponse();
  scanInitialResponse('initial-read');

  // ===========================================================================
  // Foreground state sync (page -> native)
  // ===========================================================================

  function syncTick() {
    var video = currentVideo();
    var now = Date.now();
    var urlVideoId = videoIdFromLocation();
    if (urlVideoId && urlVideoId !== state.lastVideoId) {
      // SPA navigation / new video: invalidate the old native player (including any stale
      // prepared candidate) and wait for a fresh candidate before yielding again.
      if (state.pausedByHandoff) { rollbackHandoff('video changed', false); }
      clearHandoffAckTimer();
      state.lastVideoId = urlVideoId;
      state.prepared = false;
      state.preparedVideoId = '';
      state.candidatePostedVideoId = '';
      state.nativeCandidateVideoId = '';
      state.pendingYieldVideoId = '';
      state.pendingYieldWasPlaying = false;
      state.handoffActive = false;
      state.handoffPending = false;
      state.handoffConfirmed = false;
      state.lastSentKey = '';
      state.earlyUnmuteAt = 0;
      state.earlyUnmuteVideoId = '';
      state.earlyGuardUsedVideoId = '';
      state.preHandoffMuted = false;
      state.pausedByHandoff = false;
      post({ type: 'nativeAudio', action: 'videoChanged', videoId: urlVideoId });
      info('video changed id=' + urlVideoId + ' (waiting for candidate)');
    }
    if (!video) { return; }
    if (!state.candidateVideoId && now - state.lastInitialScanAt > 2000) {
      state.lastInitialScanAt = now;
      scanInitialResponse('poll');
    }
    var playing = !video.paused && !video.ended;
    var ended = !!video.ended;
    var rate = Number(video.playbackRate) || 1;
    var time = Number(video.currentTime) || 0;
    var videoId = state.lastVideoId || urlVideoId || state.candidateVideoId || '';
    state.lastWebPlaying = playing;
    state.lastWebEnded = ended;
    state.lastWebTime = time;
    state.lastWebRate = rate;
    var stateKey = videoId + '|' + (playing ? '1' : '0') + '|' + (ended ? '1' : '0') + '|' + rate.toFixed(2);
    var changed = stateKey !== state.lastSentKey || state.lastVideo !== video;
    if (!changed && now - state.lastSyncAt < SYNC_INTERVAL_MS) { return; }
    if (changed || now - state.lastSyncAt >= SYNC_INTERVAL_MS) {
      state.lastSentKey = stateKey;
      state.lastVideo = video;
      state.lastSyncAt = now;
      post({
        type: 'nativeAudio',
        action: 'sync',
        videoId: videoId,
        time: time,
        playing: playing,
        rate: rate,
        ended: ended,
        duration: Number(video.duration) || 0
      });
    }
  }

  every(syncTick, 250);

  // ===========================================================================
  // Early-unmute guard
  // ===========================================================================
  // Tapping YouTube's "Tap to unmute" overlay while the player is still loading can pause the
  // video a moment later (device log: unmute tap at 19:38:28 -> paused 19:38:30, no audio
  // interruption). If that tap happened before playback started and a pause lands within
  // 2.5 s, resume once. Unmuting after playback has started does not arm the guard.
  var EARLY_UNMUTE_WINDOW_MS = 2500;

  function unmuteNodeFrom(target) {
    try {
      if (target && target.closest) {
        return target.closest('.ytp-unmute-box, .ytp-unmute, .ytp-unmute-text');
      }
    } catch (e) {}
    return null;
  }

  function onUnmuteTap(event) {
    if (!unmuteNodeFrom(event && event.target)) { return; }
    var video = currentVideo();
    var playing = !!(video && !video.paused && !video.ended && Number(video.readyState) >= 2);
    var videoId = videoIdFromLocation();
    if (playing) {
      state.earlyUnmuteAt = 0;
      info('early-unmute tap video=' + videoId + ' playing=1 (guard not armed)');
      return;
    }
    state.earlyUnmuteAt = Date.now();
    state.earlyUnmuteVideoId = videoId;
    info('early-unmute tap video=' + videoId + ' playing=0 readyState=' +
      (video ? video.readyState : '-') + ' (guard armed)');
  }

  try { document.addEventListener('pointerdown', onUnmuteTap, true); } catch (e) {}
  try { document.addEventListener('click', onUnmuteTap, true); } catch (e) {}

  try {
    document.addEventListener('pause', function (event) {
      var target = event && event.target;
      if (!target || target.tagName !== 'VIDEO') { return; }
      if (target !== currentVideo()) { return; }
      if (state.prepared || !state.earlyUnmuteAt) { return; }
      // Native fullscreen controls do not necessarily emit a page click.
      // Never use the early-unmute recovery to override a fullscreen pause.
      if (target.webkitDisplayingFullscreen || target.webkitPresentationMode === 'fullscreen' ||
          (window.__onlyuBg && window.__onlyuBg.isExplicitlyPaused && window.__onlyuBg.isExplicitlyPaused())) {
        state.earlyUnmuteAt = 0;
        info('early-unmute guard: preserving paused playback');
        return;
      }
      var now = Date.now();
      var elapsed = now - state.earlyUnmuteAt;
      if (elapsed < 0 || elapsed > EARLY_UNMUTE_WINDOW_MS) { state.earlyUnmuteAt = 0; return; }
      var videoId = state.earlyUnmuteVideoId || videoIdFromLocation();
      if (state.earlyGuardUsedVideoId === videoId) { return; }
      state.earlyGuardUsedVideoId = videoId;
      state.earlyUnmuteAt = 0;
      warn('early-unmute guard: pause ' + elapsed + 'ms after tap -> resume video=' + videoId);
      try {
        var player = document.querySelector('#movie_player');
        if (player && typeof player.playVideo === 'function') { player.playVideo(); }
      } catch (e) {}
      try {
        var promise = target.play();
        if (promise && typeof promise.then === 'function') {
          promise.then(function () {
            info('early-unmute guard: play resolved t=' + secondsText(target.currentTime));
          }, function (error) {
            warn('early-unmute guard: play rejected (' + ((error && error.message) || error) + ')');
          });
        }
      } catch (e) {
        warn('early-unmute guard: play threw (' + e + ')');
      }
    }, true);
  } catch (e) {}

  // ===========================================================================
  // Native -> page API
  // ===========================================================================

  function clearHandoffAckTimer() {
    if (handoffAckTimer !== null) {
      try { clearTimeout(handoffAckTimer); } catch (e) {}
      handoffAckTimer = null;
    }
  }

  // The page paused + muted its only player while waiting for native to accept the handoff.
  // If native rejects it or never answers, put the web player back exactly as it was so the
  // old background path (background.js heal/resume) can continue inside the transition window.
  function rollbackHandoff(reason, resume) {
    clearHandoffAckTimer();
    var wasYielding = state.pausedByHandoff;
    state.handoffActive = false;
    state.handoffPending = false;
    state.handoffConfirmed = false;
    state.pausedByHandoff = false;
    state.pendingYieldVideoId = '';
    state.pendingYieldWasPlaying = false;
    if (!wasYielding) { return; }
    var video = state.yieldedVideo || currentVideo();
    var restoreMuted = !!state.preHandoffMuted;
    state.yieldedVideo = null;
    state.yieldedVideoId = '';
    state.preHandoffMuted = false;
    info('handoff rollback (' + reason + ') -> restoring web video');
    if (!video) { return; }
    try { video.muted = restoreMuted; } catch (e) { warn('handoff rollback unmute failed: ' + e); }
    if (resume !== false && video === currentVideo() && !video.ended && video.paused &&
        !(window.__onlyuBg && window.__onlyuBg.isExplicitlyPaused && window.__onlyuBg.isExplicitlyPaused())) {
      try {
        var promise = video.play();
        if (promise && typeof promise.then === 'function') {
          promise.then(function () {
            info('handoff rollback video.play resolved t=' + secondsText(video.currentTime));
          }, function (error) {
            warn('handoff rollback video.play rejected (' + ((error && error.message) || error) + ')');
          });
        }
      } catch (e) {
        warn('handoff rollback video.play threw: ' + e);
      }
    }
    // Push the corrected web state immediately so native stays in sync.
    state.lastSentKey = '';
    syncTick();
  }
  window.__onlyuNativeHandoffRollback = rollbackHandoff;

  // Native found a usable direct audio candidate through its alternate InnerTube client probe.
  api.nativeCandidate = function (videoId, itag) {
    var id = String(videoId || '');
    if (!id) { return; }
    state.nativeCandidateVideoId = id;
    if (!state.candidateVideoId) { state.candidateVideoId = id; }
    info('native candidate confirmed video=' + id + ' itag=' + (itag || '-'));
  };

  // Pause + mute the web video and hand its exact clock to native. Only called when native
  // reports `prepared` for this video (or was already prepared when leaving the foreground):
  // yielding to a not-yet-ready native player leaves both sources silent.
  function yieldToNative(video, videoId, source) {
    if (!video || video.paused || video.ended ||
        (window.__onlyuBg && window.__onlyuBg.isExplicitlyPaused && window.__onlyuBg.isExplicitlyPaused())) {
      info('handoff yield skipped: web playback paused');
      return;
    }
    clearHandoffAckTimer();
    state.pendingYieldVideoId = '';
    state.pendingYieldWasPlaying = false;
    state.handoffActive = true;
    state.handoffPending = true;
    state.handoffConfirmed = false;
    var time = Number(video.currentTime);
    if (!isFinite(time) || time < 0) { time = Number(state.lastWebTime) || 0; }
    var rate = Number(video.playbackRate) || 1;
    state.preHandoffMuted = !!video.muted;
    state.pausedByHandoff = true;
    state.yieldedVideo = video;
    state.yieldedVideoId = videoId;
    state.lastWebTime = time;
    state.lastWebRate = rate;
    state.lastWebPlaying = true;
    try { video.muted = true; } catch (e) {}
    try { if (!video.paused) { video.pause(); } } catch (e) {}
    post({
      type: 'nativeAudio',
      action: 'handoffStart',
      videoId: videoId,
      time: time,
      playing: true,
      rate: rate,
      duration: Number(video.duration) || 0
    });
    handoffAckTimer = setTimeout(function () {
      handoffAckTimer = null;
      if (state.handoffPending && state.pausedByHandoff) {
        warn('handoff ack timeout after ' + HANDOFF_ACK_TIMEOUT_MS + 'ms; native did not confirm');
        rollbackHandoff('ack timeout');
      }
    }, HANDOFF_ACK_TIMEOUT_MS);
    info('handoff yield time=' + secondsText(time) + ' rate=' + rate +
      ' priorMuted=' + (state.preHandoffMuted ? '1' : '0') + ' video=' + videoId +
      ' source=' + source);
  }

  api.setPrepared = function (flag, reason, videoId) {
    var id = String(videoId || '');
    state.prepared = !!flag;
    if (flag) {
      state.preparedVideoId = id || state.lastVideoId || videoIdFromLocation() || '';
    } else if (!id || id === state.preparedVideoId) {
      state.preparedVideoId = '';
    }
    // While the page is yielded (muted/paused for a native handoff), a transient prepared=false
    // (e.g. candidate retry) must not drop handoffActive and let the old web path fight the
    // yield. Rejections and returns clear pausedByHandoff explicitly; the ack timer bounds a
    // pending yield that native never answers.
    if (!flag && !state.pausedByHandoff) {
      state.handoffActive = false;
      state.pendingYieldVideoId = '';
      state.pendingYieldWasPlaying = false;
    }
    info('native prepared -> ' + (state.prepared ? 'true' : 'false') + (reason ? ' (' + String(reason).slice(0, 160) + ')' : ''));
    // Build 41 readiness-gated yield: the page was left foreground while native was still
    // preparing. Yield now that native is ready (the web video kept playing until this point).
    if (flag && state.pendingYieldVideoId && state.preparedVideoId === state.pendingYieldVideoId) {
      var video = currentVideo();
      var pendingId = state.pendingYieldVideoId;
      var wasPlaying = state.pendingYieldWasPlaying;
      if (video && wasPlaying && !video.paused && !video.ended && videoIdFromLocation() === pendingId &&
          !(window.__onlyuBg && window.__onlyuBg.isExplicitlyPaused && window.__onlyuBg.isExplicitlyPaused())) {
        info('native ready during leave -> yielding web video now video=' + pendingId);
        yieldToNative(video, pendingId, 'prepared');
      } else {
        state.pendingYieldVideoId = '';
        state.pendingYieldWasPlaying = false;
        info('native ready during leave but web video not playing; not yielding');
      }
    }
  };

  // Native accepted the start: it has a matching player (possibly still becoming ready) and
  // will either begin the handoff or return control through handoffReturn/abort.
  api.handoffAccepted = function (payload) {
    var data = payload || {};
    if (!state.handoffPending || !state.pausedByHandoff) {
      info('handoff accepted (ignored; no pending yield) video=' + (data.videoId || '-'));
      return;
    }
    if (data.videoId && data.videoId !== state.lastVideoId) {
      info('handoff accepted (ignored; video changed) incoming=' + data.videoId + ' current=' + state.lastVideoId);
      return;
    }
    clearHandoffAckTimer();
    state.handoffPending = false;
    state.handoffConfirmed = true;
    info('handoff accepted by native video=' + (data.videoId || '-') + ' prepared=' + (state.prepared ? '1' : '0'));
  };

  // Native refused the start (no candidate, stale video, aborted before acceptance).
  api.handoffRejected = function (payload) {
    var data = payload || {};
    if (state.handoffConfirmed) {
      info('handoff rejected after acceptance; waiting for handoffReturn reason=' + (data.reason || '-'));
      return;
    }
    if (!state.handoffPending && !state.pausedByHandoff) {
      info('handoff rejected (no pending yield) reason=' + (data.reason || '-'));
      return;
    }
    info('handoff rejected by native reason=' + (data.reason || '-') + ' video=' + (data.videoId || '-'));
    rollbackHandoff('native rejected: ' + (data.reason || 'unknown'));
  };

  // Native played to the end. The web video repeats the last moment so the page sees `ended`;
  // if it can't (e.g. the end never buffers), say so for it, or the queue would stop here.
  var FINISH_TAIL_S = 0.3;
  var FINISH_TIMEOUT_MS = 2500;
  function watchFinish(video, id) {
    setTimeout(function () {
      if (video.ended || video !== currentVideo() || videoIdFromLocation() !== id) { return; }
      if (video.duration - video.currentTime > 1) { return; }
      warn('web video did not finish; reporting the end of ' + id);
      post({ type: 'player', event: 'ended', videoId: id, currentTime: video.currentTime, duration: video.duration });
    }, FINISH_TIMEOUT_MS);
  }

  api.handoffReturn = function (payload) {
    var data = payload || {};
    var video = state.yieldedVideo || currentVideo();
    var time = Number(data.time);
    var playing = !!data.playing;
    var rate = Number(data.rate) || 1;
    if (!state.pausedByHandoff) {
      // The page never yielded (no handoff / paused web video / already restored): do not
      // touch playback — a stale native clock must not seek or resume normal foreground play.
      clearHandoffAckTimer();
      state.handoffActive = false;
      state.handoffPending = false;
      state.handoffConfirmed = false;
      state.pendingYieldVideoId = '';
      state.pendingYieldWasPlaying = false;
      info('handoffReturn (no yield) time=' + secondsText(time) + ' playing=' + (playing ? '1' : '0') +
        ' rate=' + rate + ' video=' + Boolean(video));
      return;
    }
    if (data.videoId && data.videoId !== state.yieldedVideoId) { return; }
    var isCurrent = video === currentVideo() && videoIdFromLocation() === state.yieldedVideoId;
    state.yieldedVideo = null;
    state.yieldedVideoId = '';
    clearHandoffAckTimer();
    state.handoffActive = false;
    state.handoffPending = false;
    state.handoffConfirmed = false;
    state.pendingYieldVideoId = '';
    state.pendingYieldWasPlaying = false;
    info('handoffReturn time=' + secondsText(time) + ' playing=' + (playing ? '1' : '0') +
      ' rate=' + rate + ' video=' + Boolean(video) +
      ' restoreMute=' + (state.pausedByHandoff ? (state.preHandoffMuted ? '1' : '0') : '-'));
    if (!video) { state.pausedByHandoff = false; state.preHandoffMuted = false; return; }
    try {
      if (state.pausedByHandoff) {
        video.muted = !!state.preHandoffMuted;
        state.pausedByHandoff = false;
        state.preHandoffMuted = false;
      }
      if (!isCurrent) { return; }
      if (isFinite(time) && time >= 0) {
        var target = time;
        if (isFinite(video.duration) && video.duration > 0) {
          target = Math.min(target, Math.max(0, video.duration - (data.finish ? FINISH_TAIL_S : 0.05)));
        }
        if (Math.abs(video.currentTime - target) > 0.05) { video.currentTime = target; }
      }
      if (isFinite(rate) && rate > 0) { video.playbackRate = rate; }
      var explicitlyPaused = window.__onlyuBg && window.__onlyuBg.isExplicitlyPaused &&
        window.__onlyuBg.isExplicitlyPaused();
      if (playing && !video.ended && !explicitlyPaused) {
        var promise = video.play();
        if (promise && typeof promise.then === 'function') {
          promise.then(function () { info('handoffReturn video.play resolved t=' + secondsText(video.currentTime)); },
            function (error) { warn('handoffReturn video.play rejected (' + ((error && error.message) || error) + ')'); });
        }
        if (data.finish) { watchFinish(video, videoIdFromLocation()); }
      } else if (!video.paused) {
        video.pause();
      }
      // Push the corrected state up immediately so native re-syncs its muted player.
      state.lastSentKey = '';
      syncTick();
    } catch (e) {
      warn('handoffReturn failed: ' + e);
    }
  };

  // Phase 0 native-video spike: while the page's native video overlay owns playback, the
  // audio-only handoff must stand down so background/lock cannot unmute two AVPlayers.
  function nativeVideoActive() {
    try { return !!window.__onlyuNativeVideoActive; } catch (e) { return false; }
  }

  // `active()` means the handoff actually owns (or is yielding) audio — NOT merely that a
  // native player happens to be prepared. When a lock races preparation and no handoff was
  // armed, background.js must keep its old web video resume path available.
  window.__onlyuHandoff.active = function () { return !!state.handoffActive && !nativeVideoActive(); };
  window.__onlyuHandoff.isPlaying = function () {
    if (nativeVideoActive()) { return false; }
    // A pending yield is not native playback yet; only a confirmed handoff (or the still
    // prepared native player following the web clock) counts as playing natively.
    return !!((state.handoffConfirmed && state.handoffActive) ||
      (state.prepared && state.lastWebPlaying));
  };
  window.__onlyuHandoff.onLeaveForeground = function (wasPlaying) {
    if (nativeVideoActive()) {
      clearHandoffAckTimer();
      state.handoffActive = false;
      state.handoffPending = false;
      state.handoffConfirmed = false;
      info('hook LEAVE skipped: native video overlay active');
      return;
    }
    var video = currentVideo();
    // A PiP that fullscreen.js is closing because the app was left doesn't count.
    var fs = window.__onlyuFs;
    var closingPiP = !!(fs && typeof fs.isDroppingPiP === 'function' && fs.isDroppingPiP());
    if (video && !closingPiP && (
      (typeof document !== 'undefined' && document.pictureInPictureElement === video) ||
      video.webkitPresentationMode === 'picture-in-picture' ||
      video.webkitPresentationMode === 'minimized'
    )) {
      clearHandoffAckTimer();
      state.handoffActive = false;
      state.handoffPending = false;
      state.handoffConfirmed = false;
      state.pendingYieldVideoId = '';
      state.pendingYieldWasPlaying = false;
      // Tell native now. Otherwise it waits for a yield that never comes, times out and marks
      // this video unprepared, so later locks lose the native handoff.
      post({
        type: 'nativeAudio',
        action: 'handoffSkip',
        reason: 'pip',
        videoId: state.lastVideoId || videoIdFromLocation() || '',
        time: Number(video.currentTime) || 0,
        playing: !video.paused && !video.ended,
        ended: !!video.ended
      });
      info('hook LEAVE skipped: Picture-in-Picture active');
      return;
    }
    var videoId = state.lastVideoId || videoIdFromLocation() || state.candidateVideoId || '';
    // A candidate is only usable if the page actually posted a playable URL for this video,
    // or native confirmed a prepared player (e.g. one found through an alternate client).
    // Seeing a player response with no direct URL does NOT count.
    var hasCandidate = !!(
      (state.candidatePostedVideoId && state.candidatePostedVideoId === videoId) ||
      (state.nativeCandidateVideoId && state.nativeCandidateVideoId === videoId) ||
      (state.prepared && state.preparedVideoId === videoId)
    );
    info('hook LEAVE wasPlaying=' + String(!!wasPlaying) + ' prepared=' + (state.prepared ? '1' : '0') +
      ' candidate=' + (hasCandidate ? '1' : '0') +
      ' lastWebPlaying=' + (state.lastWebPlaying ? '1' : '0') + ' t=' + secondsText(state.lastWebTime) +
      ' ids[last=' + (state.lastVideoId || '-') + ' url=' + (videoIdFromLocation() || '-') +
      ' cand=' + (state.candidateVideoId || '-') + ' posted=' + (state.candidatePostedVideoId || '-') +
      ' native=' + (state.nativeCandidateVideoId || '-') +
      ' prepared=' + (state.preparedVideoId || '-') + ']');
    if (!video || !wasPlaying || video.ended) {
      // Page answers "not playing" so native cancels any fallback unmute (otherwise a stale
      // cached lastWebPlaying could unmute the AVPlayer after a user pause).
      clearHandoffAckTimer();
      state.handoffActive = false;
      state.handoffPending = false;
      state.handoffConfirmed = false;
      state.pendingYieldVideoId = '';
      state.pendingYieldWasPlaying = false;
      if (hasCandidate || state.prepared) {
        post({
          type: 'nativeAudio',
          action: 'handoffSkip',
          videoId: videoId,
          time: Number(state.lastWebTime) || 0,
          playing: false,
          ended: !!(video && video.ended)
        });
      }
      info('handoff skip (not playing) ended=' + (video && video.ended ? '1' : '0') +
        ' candidate=' + (hasCandidate ? '1' : '0'));
      return;
    }
    if (!hasCandidate) {
      // No usable native candidate for this video: do NOT pause/mute the web player. Leave
      // audio to the old web background path so background.js can undo the system pause.
      state.handoffActive = false;
      state.handoffPending = false;
      state.handoffConfirmed = false;
      state.pendingYieldVideoId = '';
      state.pendingYieldWasPlaying = false;
      info('handoff not armed (no native candidate); web fallback stays in control');
      return;
    }
    if (!state.prepared || state.preparedVideoId !== videoId) {
      // Build 41: native has a candidate but its AVPlayerItem is not ready yet. Keep the web
      // video playing (audio + lock screen stay live); yield only when setPrepared(true)
      // arrives for this video. If native never becomes ready, nothing was paused at all.
      state.handoffActive = false;
      state.handoffPending = false;
      state.handoffConfirmed = false;
      state.pendingYieldVideoId = videoId;
      state.pendingYieldWasPlaying = true;
      info('handoff pending native readiness; web stays playing video=' + videoId +
        ' prepared=' + (state.prepared ? '1' : '0') + ' preparedVideo=' + (state.preparedVideoId || '-'));
      return;
    }
    // Native is ready for this video: pause + mute the web video at the exact clock and ask
    // native to start.
    yieldToNative(video, videoId, 'leave');
  };
  window.__onlyuHandoff.onEnterForeground = function (wasPlaying) {
    clearHandoffAckTimer();
    var strandedYield = state.pausedByHandoff;
    state.handoffActive = false;
    state.handoffPending = false;
    state.handoffConfirmed = false;
    state.pendingYieldVideoId = '';
    state.pendingYieldWasPlaying = false;
    // Last-resort recovery: if no handoffReturn reached us before returning to the
    // foreground, never leave the only player paused + muted. Restore it here.
    if (strandedYield) { rollbackHandoff('enter foreground with unreturned yield'); }
    info('hook ENTER wasPlaying=' + String(!!wasPlaying) + ' prepared=' + (state.prepared ? '1' : '0') +
      ' t=' + secondsText(state.lastWebTime));
  };

  api.active = function () { return !!state.handoffActive && !nativeVideoActive(); };
  api.pageFormats = function () { return state.lastPageFormats; };
  api.status = function () {
    return {
      version: VERSION,
      spike: true,
      prepared: state.prepared,
      preparedVideoId: state.preparedVideoId,
      candidatePostedVideoId: state.candidatePostedVideoId,
      handoffActive: state.handoffActive,
      handoffPending: state.handoffPending,
      handoffConfirmed: state.handoffConfirmed,
      pendingYieldVideoId: state.pendingYieldVideoId,
      pausedByHandoff: state.pausedByHandoff,
      lastWebPlaying: state.lastWebPlaying,
      lastWebTime: state.lastWebTime,
      lastWebRate: state.lastWebRate,
      videoId: state.lastVideoId,
      candidateVideoId: state.candidateVideoId
    };
  };

  info('installed; waiting for player response');
})();
