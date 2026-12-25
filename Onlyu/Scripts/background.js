// Onlyu — background.js
// Injection: document start, all frames, page world.
// Spec: docs/USERSCRIPTS.md §2.
//
// Goal: YouTube's page keeps playing when the app is backgrounded or the screen locks.
//   1. Visibility spoof: the page always believes it is visible and focused.
//   2. Background cycle: Swift calls leaveForeground() from willResignActiveNotification —
//      while the video is still on screen — which snapshots whether it was playing.
//   3. Transition window: for 3 s before/after leaving the foreground, a pause is treated as the
//      system / page reacting to the app leaving and is undone by three independent paths:
//        a) the pause event listener (immediate),
//        b) a page-side interval started by leaveForeground() (every 250 ms),
//        c) native resume() calls from BackgroundPlaybackKeeper (immediate, then every 250 ms).
//      A pause after the window (e.g. from the lock screen later on) is respected.
//      In PiP the floating window's button sends no tap, so a pause is the user's unless it
//      arrives while the app is being left: within 3 s of going inactive, or 1 s of leaving.
//   4. Returning to the app: a pause landing just before enterForeground() (the Now Playing /
//      Dynamic Island tap pauses media as the app activates) is undone if the video was
//      playing in the background; a pause made earlier is respected.
//      In fullscreen the controls send no tap, so a pause there is only assumed to be the
//      user's: a later play() clears it. A play() there that the script did not start also
//      clears a known one, outside a background cycle. A pause within 1 s of the app going inactive is
//      the system's, and playback resumes on return.
//   5. Native API on window.__onlyuBg: leaveForeground(), enterForeground(), resume(),
//      isPlaying(), resumeAfterInterruption(), remotePause(), remotePlay(), remoteToggle(),
//      remoteSeek(t).
//   6. Picture check on return: iOS can leave the web video's picture stuck while its audio
//      plays. enterForeground() checks that new frames keep arriving and, if not, tries one
//      pause+play and then one seek to the current position.
//   7. Gap measure: for 3 s from going inactive, and again from returning, logs how much audio
//      was lost (media clock against wall clock). canSkipBackgroundPause() tells
//      BackgroundPauseGuard whether WebKit's own background pause may be skipped. When it is,
//      native calls leaveForeground(true) and the web video is never handed to native audio.
(function () {
  'use strict';

  var VERSION = '0.9.8';

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: 'background', level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuBg) { return; }

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }

  var bg = { version: VERSION };
  window.__onlyuBg = bg;

  // Passive in non-YouTube frames and in sub-frames: only the top YouTube frame decides
  // playback/visibility, so embeds and iframes cannot fight the main player.
  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  if (!onYouTubeHost() || !isTopFrame) {
    post({ type: 'scriptInstalled', script: 'background', version: VERSION });
    return;
  }

  // On device the system transition pause lands within ~60 ms of willResignActive (before or
  // after) on a quick lock / fast swipe. A slow home-indicator swipe can take longer: the
  // system pauses the media when the gesture is recognised and willResignActive reaches the
  // page up to ~1.5 s later (device log 15:29:33: pauseDelta=-1393). So a pause before
  // leaveForeground is the system's transition pause when it is within 1 s unconditionally,
  // or within SLOW_TRANSITION_TOLERANCE_MS and NOT caused by an in-page tap/click/key (the
  // home-indicator swipe is a system gesture and never reaches the page). Anything paused
  // more than 1 s AFTER leaving the foreground is a user pause (Dynamic Island / Control
  // Center / lock screen) and must stick on the first press.
  // Device log 19:42: lock/backgrounding produced system pauses at ~518 ms and ~1521 ms after
  // willResignActive (WebKit pauses again around didEnterBackground / audio interruption).
  // The window must cover those late system pauses, not just the first 1 s.
  var TRANSITION_WINDOW_MS = 3000;             // pauses within 3 s AFTER leaving the foreground are undone
  var TRANSITION_PAUSE_TOLERANCE_MS = 1000;    // a pause within 1 s BEFORE leaveForeground is always the system's pause
  var SLOW_TRANSITION_TOLERANCE_MS = 3500;     // slow swipe: pause may precede willResignActive by up to ~3.5 s
  var USER_INTERACTION_LOOKBACK_MS = 1200;     // a press on a play/pause control this close before the pause marks it user-initiated
  var TAP_LOOKBACK_MS = 350;                   // same for a completed tap anywhere else (mobile Play/Pause can be a bare <div>)
  var TAP_SLOP_PX = 12;                        // a touch that travels further is a swipe, never a tap
  var RETURN_GRACE_MS = 700;                   // the app-return pause can land this long AFTER enterForeground
  var INTERRUPTION_PAUSE_MS = 1500;            // WebKit's pause and the interruption notification land this close together

  var lastPauseAt = 0;
  var lastInteractionAt = 0;                // any touch/click/key: only used to recognise user-initiated PLAY
  var lastControlAt = 0;                    // press on a recognised play/pause control
  var lastTapAt = 0;                        // completed tap/click/key anywhere
  var tapStart = null;
  var returnGraceUntil = 0;
  var interruptionAt = 0;
  var pipPauseIntentAt = 0;                 // pause intent inferred only from a pause event in PiP
  var stallWatchFrom = 0;                   // stall watchdog window start (leave, or a later remote play)
  var HEAL_INTERVAL_MS = 250;               // page-side self-heal/watchdog cadence during the cycle
  // Device log 19:57 (build 32): after the lock-screen pause the pause-net's play() resolved and
  // video.paused became false, but WebKit's media clock froze (t=11.48 at leave, 13.75 on return
  // 12 s later) and audio stayed silent. Native resume()/self-heal only act on paused=true, so
  // no retry ever ran while the lock-screen Now Playing scrubber kept extrapolating progress from
  // the "playing" state. A stall watchdog now checks that currentTime actually advances while the
  // element reports playing, and kicks it with pause()+play() (play() alone is a no-op when
  // paused is already false). It runs regardless of the 3 s user-pause window because a real user
  // pause flips paused=true, which is handled separately and stays respected.
  var STALL_FREEZE_MS = 900;                // playing flag true but currentTime frozen this long = stall
  var STALL_RETRY_MS = 900;                 // minimum spacing between pause()+play() kicks
  var STALL_WATCH_MS = 8000;                // watch for ghosts / retry kicks this long after leaving
  var STALL_PAUSE_GRACE_MS = 400;           // ignore the pause event generated by our own kick
  var stallLastTime = 0;
  var stallLastProgressAt = 0;
  var stallLastKickAt = 0;
  var internalPauseAt = 0;
  var internalPauseVideo = null;

  // Optional page-side hook for audio-handoff.js (feasibility spike): called on foreground
  // transitions without changing anything if the module is absent.
  function notifyHandoff(method, arg) {
    try {
      var handoff = window.__onlyuHandoff;
      if (handoff && typeof handoff[method] === 'function') { handoff[method](arg); }
    } catch (e) {
      log('warn', 'handoff hook ' + method + ' failed: ' + e);
    }
  }

  // True while audio-handoff.js (spike) owns the audible playback through its shadow
  // <audio> element. During a handoff the old video resume paths must stand down: the
  // handoff pauses the (muted) video itself and manages the audio element.
  function handoffActive() {
    try {
      var handoff = window.__onlyuHandoff;
      return !!(handoff && typeof handoff.active === 'function' && handoff.active());
    } catch (e) { return false; }
  }

  function handoffIsPlaying() {
    try {
      var handoff = window.__onlyuHandoff;
      return !!(handoff && typeof handoff.isPlaying === 'function' && handoff.isPlaying());
    } catch (e) { return false; }
  }

  var inBackgroundCycle = false;
  var departure = null;
  var hiddenAt = 0;
  var wasPlaying = false;
  var healTimer = null;
  var resumeAttempts = 0;
  // Explicit user pause from the lock screen / Control Center / Dynamic Island (delivered by
  // WebFallbackRemoteControl or the native handoff). A remote command never reaches the page
  // as a touch/click, so it cannot be told apart from the system transition pause by timing;
  // this flag makes the pause-net, self-heal, native resume and return-to-foreground resume
  // respect the user's press immediately, even inside the 3 s transition window (v0.5.2).
  var userPausedInCycle = false;
  var lastRemotePauseAt = 0;
  var lastAutoPlayAt = 0;
  var explicitPauseVideo = null;
  var explicitPauseKey = '';
  var fullscreenPauseAssumed = false;       // the recorded pause is a fullscreen guess: Play may clear it
  var fullscreenVideo = null;
  var nativeAudioInCycle = false;           // the handoff owned the audio at some point this cycle
  var pictureCheck = null;                  // the running picture check after a return, if any
  var PICTURE_CHECK_MS = 8000;              // the whole check, recovery steps included
  var PICTURE_TICK_MS = 100;
  var PICTURE_STUCK_CLOCK_S = 0.8;          // clock advanced this far with no new frame = stuck
  var PICTURE_OK_CLOCK_S = 1;               // frames still coming after this much playback = moving
  var PICTURE_OK_FRAMES = 2;                // one frame can come from a seek on a frozen picture

  // How much audio leaving the app cost. The media clock is compared with the wall clock,
  // because `paused=false` can hide silence.
  var gapWatch = null;
  var GAP_WINDOW_MS = 3000;
  var GAP_MIN_MS = 150;                     // less than this is timer and clock jitter

  function cancelGapWatch() {
    if (!gapWatch) { return; }
    clearTimeout(gapWatch.timer);
    gapWatch = null;
  }

  function startGapWatch(video, label) {
    cancelGapWatch();
    var now = Date.now();
    // A pause can reach the page before the app says it is going inactive.
    var early = video.paused && lastPauseAt && now - lastPauseAt <= SLOW_TRANSITION_TOLERANCE_MS;
    var watch = {
      video: video, key: videoKey(), at: now, label: label,
      from: early ? lastPauseAt : now,
      clock: Number(video.currentTime) || 0,
      pauseAt: early ? lastPauseAt : 0,
      playingAt: 0
    };
    watch.timer = setTimeout(function () { finishGapWatch(watch); }, GAP_WINDOW_MS);
    gapWatch = watch;
  }

  function finishGapWatch(watch) {
    if (watch !== gapWatch) { return; }
    gapWatch = null;
    var video = watch.video;
    if (handoffActive() || explicitlyPaused() || currentVideo() !== video || videoKey() !== watch.key || video.ended) {
      log('debug', 'audio gap ' + watch.label + ' not measured (audio moved, user pause or another video)');
      return;
    }
    var moved = (Number(video.currentTime) || 0) - watch.clock;
    var lost = Math.round(Date.now() - watch.from - moved * 1000 / (video.playbackRate || 1));
    var clock = 'clock moved ' + moved.toFixed(2) + ' s';
    if (lost < GAP_MIN_MS && !video.paused) {
      log('info', 'no gap ' + watch.label + ' (' + clock + (watch.pauseAt ? ', paused briefly' : '') + ')');
      return;
    }
    function offset(at) { return at ? (at >= watch.at ? '+' : '') + String(at - watch.at) : '-'; }
    log('info', 'audio gap ' + watch.label + ' ' + String(Math.max(0, lost)) + ' ms (pause at ' + offset(watch.pauseAt) +
      ', playing at ' + offset(watch.playingAt) + ', ' + clock + ')');
  }

  document.addEventListener('pause', function (event) {
    if (gapWatch && event.target === gapWatch.video && !gapWatch.pauseAt) { gapWatch.pauseAt = Date.now(); }
  }, true);
  document.addEventListener('playing', function (event) {
    if (gapWatch && event.target === gapWatch.video && gapWatch.pauseAt && !gapWatch.playingAt) {
      gapWatch.playingAt = Date.now();
    }
  }, true);

  function isInPiP(video) {
    if (!video) { return false; }
    try {
      if (document.pictureInPictureElement === video) { return true; }
    } catch (e) {}
    try {
      if (video.webkitPresentationMode === 'picture-in-picture' ||
          video.webkitPresentationMode === 'minimized') { return true; }
    } catch (e) {}
    return false;
  }

  // What WebKit reports, to tell a visible PiP window from stale PiP state.
  function pipText(video) {
    var element = false;
    var wanted = '-';
    try { element = document.pictureInPictureElement === video; } catch (e) {}
    try {
      var fs = window.__onlyuFs;
      if (fs && typeof fs.isPiPWanted === 'function') { wanted = String(!!fs.isPiPWanted()); }
    } catch (e) {}
    return 'mode=' + String(video.webkitPresentationMode || '-') + ' pipElement=' + String(element) +
      ' pipWanted=' + wanted;
  }

  function isDroppingPiP() {
    try {
      var fs = window.__onlyuFs;
      return !!(fs && typeof fs.isDroppingPiP === 'function' && fs.isDroppingPiP());
    } catch (e) { return false; }
  }

  // A pause in PiP or fullscreen is taken as the user's, but the system can make one too.
  // Logged with what surrounded it, so a wrong call can be found in the device log.
  var assumedUserPauseAt = 0;

  function logAssumedPause(where, video, detail) {
    var now = Date.now();
    assumedUserPauseAt = now;
    function ago(at) { return at ? String(now - at) + 'ms' : '-'; }
    log('info', 'pause taken as the user\'s (' + where + '): leaving=' + String(inBackgroundCycle || !!departure) +
      ' tap=' + ago(lastTapAt) + ' control=' + ago(lastControlAt) +
      ' interruption=' + ago(interruptionAt) + (detail ? ' ' + detail : '') + ' ' + stateText());
  }

  function logAfterAssumedPause(what) {
    var since = Date.now() - assumedUserPauseAt;
    if (assumedUserPauseAt && since <= 3000) {
      log('info', what + ' ' + String(since) + 'ms after a pause taken as the user\'s; it may have been the system\'s');
    }
    assumedUserPauseAt = 0;
  }

  function isNativeFullscreen(video) {
    if (!video) { return false; }
    // Entering PiP ends fullscreen without this page hearing `webkitendfullscreen`.
    if (isInPiP(video)) { return false; }
    if (video.webkitDisplayingFullscreen === false && video.webkitPresentationMode !== 'fullscreen') {
      if (fullscreenVideo === video) { fullscreenVideo = null; }
      return false;
    }
    return fullscreenVideo === video || video.webkitDisplayingFullscreen === true ||
      video.webkitPresentationMode === 'fullscreen';
  }

  // Native fullscreen controls need not deliver a click to the page.
  document.addEventListener('webkitbeginfullscreen', function (event) {
    if (event.target && event.target.tagName === 'VIDEO') { fullscreenVideo = event.target; }
  }, true);
  document.addEventListener('webkitendfullscreen', function (event) {
    if (event.target === fullscreenVideo) { fullscreenVideo = null; }
  }, true);

  function videoKey() {
    try { var match = (location.search || '').match(/[?&]v=([^&]+)/); return (location.pathname || '') + ':' + (match ? match[1] : ''); }
    catch (e) { return ''; }
  }

  function explicitlyPaused() {
    if (!userPausedInCycle) { return false; }
    if (explicitPauseKey === videoKey() &&
        (/[?&]v=/.test(location.search || '') || explicitPauseVideo === currentVideo())) { return true; }
    clearPauseIntent();
    return false;
  }

  function markPauseIntent() {
    fullscreenPauseAssumed = false;
    userPausedInCycle = true;
    pipPauseIntentAt = 0;
    returnGraceUntil = 0;
    explicitPauseVideo = currentVideo();
    explicitPauseKey = videoKey();
    stopHealTimer();
  }

  function clearPauseIntent() {
    fullscreenPauseAssumed = false;
    userPausedInCycle = false;
    pipPauseIntentAt = 0;
    explicitPauseVideo = null;
    explicitPauseKey = '';
    lastRemotePauseAt = 0;
  }

  // Fullscreen controls send no tap, so the pause is only assumed to be the user's. A pause
  // already known to be theirs (lock screen, a recognised control or tap) stays strict.
  function markFullscreenPause(pauseAt) {
    var strict = (explicitlyPaused() && !fullscreenPauseAssumed) || isUserInitiatedPause(pauseAt);
    markPauseIntent();
    fullscreenPauseAssumed = !strict;
  }

  // Such a guess gives way to playback the app itself did not ask for while paused.
  function clearAssumedPause() {
    if (!fullscreenPauseAssumed || inBackgroundCycle || handoffActive()) { return false; }
    clearPauseIntent();
    log('debug', 'playing again cleared the assumed fullscreen pause');
    return true;
  }

  // Fullscreen's Play sends no tap either, so there a `play` the script did not start also ends
  // a strict pause. The two windows refuse our own play() and one racing a lock-screen pause.
  function clearPauseForFullscreenPlay(video) {
    if (!isNativeFullscreen(video) || inBackgroundCycle || handoffActive()) { return false; }
    var now = Date.now();
    if (now - lastAutoPlayAt <= 1500 || now - lastRemotePauseAt <= 1000) { return false; }
    clearPauseIntent();
    log('debug', 'fullscreen play cleared the recorded pause');
    return true;
  }

  function currentVideo() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function isPlaying(video) {
    return !!video && !video.paused && !video.ended;
  }

  function stateText() {
    var video = currentVideo();
    var t = '-';
    try {
      if (video && isFinite(Number(video.currentTime))) { t = Number(video.currentTime).toFixed(2); }
    } catch (e) { t = '-'; }
    var ready = (video && typeof video.readyState === 'number') ? String(video.readyState) : '-';
    return 'video=' + (video ? 'yes' : 'no') +
      ' paused=' + (video ? String(!!video.paused) : '-') +
      ' ended=' + (video ? String(!!video.ended) : '-') +
      ' t=' + t +
      ' ready=' + ready +
      ' cycle=' + String(inBackgroundCycle) +
      ' wasPlaying=' + String(wasPlaying) +
      ' elapsed=' + (hiddenAt ? String(Date.now() - hiddenAt) : '-') +
      ' pauseDelta=' + (lastPauseAt && hiddenAt ? String(lastPauseAt - hiddenAt) : '-');
  }

  function tryPlay(video, source) {
    if (explicitlyPaused() || !video || !video.paused || video.ended) { return false; }
    try {
      lastAutoPlayAt = Date.now();
      log('debug', 'automatic playback request: ' + source);
      var promise = video.play();
      if (promise && typeof promise.then === 'function') {
        promise.then(function () {
          log('info', source + ': play() resolved; ' + stateText());
        }, function (error) {
          var name = (error && error.name) || 'Error';
          var message = (error && error.message) || '';
          log('warn', source + ': play() rejected (' + name + ' ' + message + '); ' + stateText());
        });
      }
      return true;
    } catch (e) {
      log('warn', source + ': play() threw (' + e + ')');
      return false;
    }
  }

  // ===========================================================================
  // 1. Visibility spoof — only if the native properties are configurable.
  // ===========================================================================

  function defineValue(target, prop, value) {
    try {
      var descriptor = Object.getOwnPropertyDescriptor(target, prop);
      if (descriptor && descriptor.configurable === false) { return false; }
      Object.defineProperty(target, prop, { configurable: true, get: function () { return value; } });
      return true;
    } catch (e) {
      return false;
    }
  }

  var proto = null;
  try { proto = Document.prototype; } catch (e) { proto = null; }
  if (proto) {
    defineValue(proto, 'hidden', false);
    defineValue(proto, 'webkitHidden', false);
    defineValue(proto, 'visibilityState', 'visible');
    defineValue(proto, 'webkitVisibilityState', 'visible');
    try {
      Object.defineProperty(proto, 'hasFocus', {
        configurable: true,
        writable: true,
        value: function () { return true; }
      });
    } catch (e) {}
  } else {
    log('warn', 'Document.prototype unavailable; visibility spoof skipped');
  }

  // ===========================================================================
  // 2. Background cycle — snapshot taken while the app is still on screen.
  // ===========================================================================

  function stopHealTimer() {
    if (healTimer !== null) {
      try { clearInterval(healTimer); } catch (e) {}
      healTimer = null;
    }
  }

  function healTick() {
    if (handoffActive()) { nativeAudioInCycle = true; return; }
    if (explicitlyPaused()) { stopHealTimer(); return; }
    if (!inBackgroundCycle || !wasPlaying || !hiddenAt) { stopHealTimer(); return; }
    var now = Date.now();
    var elapsed = now - hiddenAt;
    var watched = now - (stallWatchFrom || hiddenAt);
    var video = currentVideo();
    if (!video || video.ended) {
      if (elapsed > TRANSITION_WINDOW_MS) { stopHealTimer(); }
      return;
    }
    if (video.paused) {
      // A real pause inside the transition window is the system pausing the media; undo it.
      // A pause after the window is the user's (lock screen / Dynamic Island) and must stick.
      if (elapsed > TRANSITION_WINDOW_MS) { stopHealTimer(); return; }
      tryPlay(video, 'self-heal');
      return;
    }
    // The element reports playing. Verify the media clock is actually advancing.
    var t = Number(video.currentTime);
    if (!isFinite(t)) {
      if (watched > STALL_WATCH_MS) { stopHealTimer(); }
      return;
    }
    if (Math.abs(t - stallLastTime) > 0.05) {
      stallLastTime = t;
      stallLastProgressAt = now;
    }
    var frozenMs = stallLastProgressAt ? now - stallLastProgressAt : 0;
    if (frozenMs >= STALL_FREEZE_MS && now - stallLastKickAt >= STALL_RETRY_MS) {
      if (watched >= STALL_WATCH_MS) {
        log('warn', 'stalled playback gave up after ' + String(watched) + ' ms (frozen at t=' +
          t.toFixed(2) + '); pausing element so Now Playing matches');
        try { video.pause(); } catch (e) {}
        stopHealTimer();
        return;
      }
      stallLastKickAt = now;
      stallLastProgressAt = now; // require another full freeze interval before the next kick
      var at = '-';
      try { at = Number(video.currentTime).toFixed(2); } catch (e) {}
      var ready = (typeof video.readyState === 'number') ? String(video.readyState) : '-';
      log('warn', 'stalled: video reports playing but currentTime frozen for ' + String(Math.round(frozenMs)) +
        ' ms (t=' + at + ' ready=' + ready + '); pause+play kick');
      kickStalledPlayback(video, 'stall-kick', function () { return inBackgroundCycle && wasPlaying; });
      return;
    }
    if (watched > STALL_WATCH_MS) { stopHealTimer(); }
  }

  function kickStalledPlayback(video, source, stillValid) {
    internalPauseAt = Date.now();
    internalPauseVideo = video;
    try { video.pause(); } catch (e) {}
    // Re-issue play on the next task so the pause event from our own pause() drains first
    // (the pause listener ignores it); play() alone on a paused=false element is a no-op.
    setTimeout(function () {
      if (!stillValid() || handoffActive() || explicitlyPaused()) { return; }
      if (currentVideo() !== video || !video.paused || video.ended) { return; }
      tryPlay(video, source);
    }, 0);
  }

  // ---- Picture check on return -------------------------------------------------
  // iOS stops drawing a web video's picture in the background and WebKit can fail to start
  // again, leaving a frozen frame under running audio (not confirmed by a device log; WebKit bug
  // 261834 is similar but not the known cause). The clock and paused=false both look healthy
  // then, so only new video frames that keep coming prove the picture moves.

  function cancelPictureCheck() {
    if (!pictureCheck) { return; }
    try { clearInterval(pictureCheck.timer); } catch (e) {}
    pictureCheck = null;
  }

  function startPictureCheck(source) {
    cancelPictureCheck();
    var video = currentVideo();
    if (!video || typeof video.requestVideoFrameCallback !== 'function') { return; }
    var check = { video: video, key: videoKey(), source: source, startedAt: Date.now(),
      baseline: null, lastFrameClock: 0, frames: 0, step: 0, timer: null };
    pictureCheck = check;
    check.timer = setInterval(function () { pictureTick(check); }, PICTURE_TICK_MS);
    pictureTick(check);
  }

  function restartPictureMeasure(check) {
    check.baseline = check.lastFrameClock = Number(check.video.currentTime);
    check.frames = 0;
  }

  // Starts measuring this step and asks for frames, one after another.
  function armPictureFrame(check) {
    var step = check.step;
    restartPictureMeasure(check);
    function request() {
      try {
        check.video.requestVideoFrameCallback(function () {
          if (check !== pictureCheck || check.step !== step) { return; }
          check.frames += 1;
          check.lastFrameClock = Number(check.video.currentTime);
          request();
        });
      } catch (e) {
        log('warn', 'picture check: requestVideoFrameCallback threw (' + e + ')');
        cancelPictureCheck();
      }
    }
    request();
  }

  function pictureTick(check) {
    if (check !== pictureCheck) { return; }
    var video = check.video;
    if (Date.now() - check.startedAt > PICTURE_CHECK_MS || explicitlyPaused() || handoffActive() ||
        currentVideo() !== video || videoKey() !== check.key || video.ended || isInPiP(video)) {
      cancelPictureCheck();
      return;
    }
    if (video.paused) {
      // Before the first look this is a video still resuming; later it is a pause by someone
      // else, unless it is the one our own kick just made.
      if (check.baseline !== null && internalPauseVideo !== video) { cancelPictureCheck(); }
      return;
    }
    if (check.baseline === null) {
      if (!video.videoWidth) { cancelPictureCheck(); return; }
      armPictureFrame(check);
      return;
    }
    var t = Number(video.currentTime);
    if (t < check.lastFrameClock) { restartPictureMeasure(check); return; }   // a seek back
    // A clock that is not advancing is buffering, not a stuck picture.
    if (t - check.lastFrameClock >= PICTURE_STUCK_CLOCK_S) { recoverPicture(check); return; }
    if (check.frames >= PICTURE_OK_FRAMES && t - check.baseline >= PICTURE_OK_CLOCK_S) {
      log('info', 'picture ok after return' +
        (check.step ? ' (recovered by ' + (check.step === 1 ? 'pause+play' : 'seek') + ')' : '') +
        ' audio=' + check.source + ' seen=' + check.frames);
      cancelPictureCheck();
    }
  }

  function recoverPicture(check) {
    var video = check.video;
    var frames = '-';
    try { frames = String(video.getVideoPlaybackQuality().totalVideoFrames); } catch (e) {}
    var detail = ' audio=' + check.source + ' frames=' + frames + ' seen=' + check.frames + ' ' + stateText();
    if (isNativeFullscreen(video)) {
      // Frame callbacks may not be reliable in native fullscreen: record it, touch nothing.
      log('warn', 'picture stuck in fullscreen; not recovering' + detail);
      cancelPictureCheck();
      return;
    }
    if (check.step >= 2) {
      log('warn', 'picture still stuck after pause+play and seek; giving up' + detail);
      cancelPictureCheck();
      return;
    }
    check.step += 1;
    check.baseline = null;
    log('warn', 'picture stuck (' + (check.step === 1 ? 'pause+play' : 'seek') + ')' + detail);
    if (check.step === 1) {
      kickStalledPlayback(video, 'picture-kick', function () { return check === pictureCheck; });
      return;
    }
    try { video.currentTime = video.currentTime; } catch (e) { log('warn', 'picture seek threw (' + e + ')'); }
    armPictureFrame(check);
  }

  function startHealTimer() {
    stopHealTimer();
    healTimer = setInterval(healTick, HEAL_INTERVAL_MS);
  }

  /**
   * Called from Swift on willResignActiveNotification. This is the authoritative "was it
   * playing when the user left?" snapshot.
   *
   * Every call opens a FRESH cycle. iOS fires a pause event just before the app's
   * willResignActive handler reaches JavaScript (observed: 41 ms before on a fast swipe,
   * ~1.4 s before on a slow home-indicator swipe), so a system pause that landed a short
   * time before this call is the transition pause, not a user pause. In-app user pauses are
   * recognised by a recent touch/click/key event (see isUserInitiatedPause). Without this a stale cycle opened earlier by a swallowed blur would also make
   * the elapsed-time checks think the transition was over before it began.
   */
  bg.leaveForeground = function (keepWeb) {
    var now = Date.now();
    logAfterAssumedPause('leaving the app');
    cancelPictureCheck();
    nativeAudioInCycle = false;
    hiddenAt = now;
    stallWatchFrom = now;
    returnGraceUntil = 0;
    // Preserve explicit pauses across a rapid leave until playback actually resumes.
    var startVideo = currentVideo();
    var startTime = Number(startVideo && startVideo.currentTime);
    stallLastTime = isFinite(startTime) ? startTime : 0;
    stallLastProgressAt = now;
    stallLastKickAt = 0;
    internalPauseAt = 0;
    internalPauseVideo = null;
    // Fullscreen's native controls can pause without a DOM interaction or even a
    // delivered pause event yet. Prefer the observed paused state at departure.
    if (!inBackgroundCycle && !isDroppingPiP() && isNativeFullscreen(startVideo) && startVideo.paused &&
        !startVideo.ended && !handoffActive() && !(departureMatches(startVideo) && departure.systemPause)) {
      markFullscreenPause(lastPauseAt >= now - TRANSITION_PAUSE_TOLERANCE_MS ? lastPauseAt : 0);
      log('debug', 'fullscreen paused at departure -> preserving pause');
    }
    var savedPlaying = departureMatches(startVideo) && departure.playing &&
      !(lastPauseAt >= departure.at && isUserInitiatedPause(lastPauseAt));
    wasPlaying = !explicitlyPaused() && (isPlaying(startVideo) || savedPlaying);
    var transitionPause = !wasPlaying && !explicitlyPaused() && isTransitionPause(now);
    if (transitionPause && !explicitlyPaused()) {
      wasPlaying = true;
    }
    inBackgroundCycle = true;
    departure = null;
    resumeAttempts = 0;
    if (wasPlaying) { startHealTimer(); } else { stopHealTimer(); }
    log('debug', 'leaveForeground: playing=' + String(wasPlaying) +
      (transitionPause ? ' (system pause ' + String(now - lastPauseAt) + ' ms before resign)' : '') +
      ' ' + stateText());
    // WebKit may already have paused during inactivity. Restore the intended state before
    // asking the handoff to yield the web player; the fallback timer covers a failed play.
    if (wasPlaying && savedPlaying && startVideo && startVideo.paused) { tryPlay(startVideo, 'background-entry'); }
    // With WebKit's background pause skipped, yielding to native audio would be the only break.
    if (keepWeb) { log('info', 'web video keeps playing; native handoff not used'); }
    else { notifyHandoff('onLeaveForeground', wasPlaying); }
    if (handoffActive()) { nativeAudioInCycle = true; }
    // Keep the heal timer alive even when a handoff is active: healTick() returns immediately
    // while handoffActive() is true, but if the handoff aborts / never arms (lock race with
    // native player preparation) the timer must still be there to recover the web video.
    return wasPlaying;
  };

  // When the user taps the Now Playing item / Dynamic Island card to return to the app, iOS
  // pauses the media as the app becomes active (device log: pause event ~immediately before
  // didBecomeActive, 3.1 s after backgrounding). A pause that close to returning, while the
  // video was playing in the background, is that transition pause — undo it. A pause made
  // earlier (the user pressed pause on the Lock Screen / Dynamic Island, then opened the app)
  // is older than this tolerance and stays paused.
  var FOREGROUND_PAUSE_TOLERANCE_MS = 500;

  /** Called from Swift when the app becomes active again (or after a transient inactive state). */
  bg.enterForeground = function () {
    var now = Date.now();
    var wasCycle = inBackgroundCycle;
    var returnAudio = nativeAudioInCycle || handoffActive() ? 'native' : 'web';
    cancelGapWatch();
    var transientVideo = !wasCycle ? currentVideo() : null;
    // The app was never left, so that PiP pause was made over it (e.g. Control Center).
    if (departureMatches(transientVideo) && departure.pipPause && transientVideo.paused) { markPauseIntent(); }
    var resumeTransient = departureMatches(transientVideo) && departure.playing &&
      !explicitlyPaused() && transientVideo && transientVideo.paused && !transientVideo.ended &&
      !(lastPauseAt >= departure.at && isUserInitiatedPause(lastPauseAt));
    // The system's pause can also land just after an inactive-only return in fullscreen.
    var fullscreenReturn = departureMatches(transientVideo) && departure.playing &&
      isNativeFullscreen(transientVideo);
    departure = null;
    var wasPlayingInCycle = wasCycle && wasPlaying;
    var video = wasPlayingInCycle ? currentVideo() : null;
    var resumeOnReturn = !!(
      !explicitlyPaused() &&
      video && video.paused && !video.ended &&
      lastPauseAt && now - lastPauseAt <= FOREGROUND_PAUSE_TOLERANCE_MS
    );
    stopHealTimer();
    returnGraceUntil = (wasPlayingInCycle || fullscreenReturn) && !explicitlyPaused() ? now + RETURN_GRACE_MS : 0;
    inBackgroundCycle = false;
    hiddenAt = 0;
    stallWatchFrom = 0;
    wasPlaying = false;
    stallLastTime = 0;
    stallLastProgressAt = 0;
    stallLastKickAt = 0;
    internalPauseAt = 0;
    internalPauseVideo = null;
    // Let the handoff unwind/roll back first: it may restore and resume the web video itself,
    // and it may clear its active flag so the final resume below is no longer suppressed.
    notifyHandoff('onEnterForeground', wasPlayingInCycle);
    // Returning is measured too: a break on unlock would not show otherwise.
    var current = wasPlayingInCycle && !explicitlyPaused() && !handoffActive() ? video : null;
    if (current && (!current.paused || resumeOnReturn)) { startGapWatch(current, 'returning'); }
    if (resumeTransient && !handoffActive()) {
      tryPlay(transientVideo, 'inactive-return');
    } else if (resumeOnReturn && !handoffActive()) {
      var played = tryPlay(video, 'enterForeground');
      log('debug', 'enterForeground: pause ' + String(now - lastPauseAt) + ' ms before return -> ' +
        (played ? 'resuming' : 'not resumed'));
    } else if (wasCycle) {
      log('debug', 'enterForeground: cycle reset');
    }
    if (wasCycle) { startPictureCheck(returnAudio); }
    // Player buttons are not placed while away; catch up once (chevron first, it joins the row).
    try { if (window.__onlyuMini && window.__onlyuMini.placeChevron) { window.__onlyuMini.placeChevron(); } } catch (e) {}
    try { if (window.__onlyuFs && window.__onlyuFs.placeControls) { window.__onlyuFs.placeControls(); } } catch (e) {}
    return true;
  };

  // Labels are matched whole: "Autoplay is on", "Playlist" and "Playback speed" also contain
  // "play" but are not the play/pause control.
  var PLAY_PAUSE_LABEL_RE = /^\s*(play|pause|resume)(\s+(video|playback))?\s*(\(.*\)|keyboard shortcut.*)?\s*$/i;
  function isPlayPauseControl(target) {
    if (!target || !target.closest) { return false; }
    if (target.closest('.ytp-play-button, .onlyu-mini-pause, .ytp-large-play-button, player-control-play-pause-icon')) { return true; }
    var labelled = target.closest('[aria-label]');
    var label = labelled && labelled.getAttribute ? labelled.getAttribute('aria-label') : '';
    if (label) { return PLAY_PAUSE_LABEL_RE.test(label); }
    return !!target.closest('.player-middle-controls button');
  }

  function eventPoint(event) {
    var touch = (event.changedTouches && event.changedTouches[0]) || (event.touches && event.touches[0]) || event;
    return typeof touch.clientX === 'number' ? { x: touch.clientX, y: touch.clientY } : null;
  }

  // A tap is a click, a key press, or a touch that ends where it started (YouTube may cancel
  // the click). Swipes, including one that turns into the Home gesture, never count.
  function noteTap(event) {
    var type = event.type;
    if (type === 'click' || type === 'keydown') { lastTapAt = Date.now(); return; }
    if (type === 'touchstart' || type === 'pointerdown') { tapStart = eventPoint(event); return; }
    if (type !== 'touchend' && type !== 'pointerup') { return; }
    var end = eventPoint(event);
    if (tapStart && end && Math.abs(end.x - tapStart.x) <= TAP_SLOP_PX && Math.abs(end.y - tapStart.y) <= TAP_SLOP_PX) {
      lastTapAt = Date.now();
    }
  }

  // In-page user interaction tracking: a tap on YouTube's pause button (or a click / key)
  // fires these; the system home-indicator swipe does not reach the page.
  function noteInteraction(event) {
    // Record intent before the media pause event, which can arrive after willResignActive.
    var target = event && event.target;
    var settings = target && target.closest && target.closest(
      '[data-onlyu-top-kind="settings"], .ytp-settings-button, [class*="settings-button"], ytm-settings-button, [aria-label="Settings"], ' +
      '.player-settings-icon, [aria-label="Playback Settings"], bottom-sheet-container, ' +
      '.ytp-settings-menu, .ytp-popup, ytm-menu-popup-renderer, .ytSpecBottomSheetLayoutContentWrapper, [role="menu"], ytm-sheet'
    );
    // Settings interactions may cause WebKit to pause the video. They do not
    // represent a request to pause playback.
    if (settings) { lastInteractionAt = 0; lastControlAt = 0; lastTapAt = 0; tapStart = null; return; }
    lastInteractionAt = Date.now();
    noteTap(event);
    if (!isPlayPauseControl(target)) { return; }
    lastControlAt = lastInteractionAt;
    if (event.type !== 'click') { return; }
    if (isPlaying(currentVideo())) { markPauseIntent(); }
    else { clearPauseIntent(); }
  }
  var INTERACTION_EVENTS = ['touchstart', 'pointerdown', 'mousedown', 'touchend', 'pointerup', 'click', 'keydown'];
  for (var n = 0; n < INTERACTION_EVENTS.length; n++) {
    try { document.addEventListener(INTERACTION_EVENTS[n], noteInteraction, true); } catch (e) {}
  }

  function isUserInitiatedPause(pauseAt) {
    if (!pauseAt) { return false; }
    function within(at, lookback) { return !!at && at >= pauseAt - lookback && at <= pauseAt + 100; }
    return within(lastControlAt, USER_INTERACTION_LOOKBACK_MS) || within(lastTapAt, TAP_LOOKBACK_MS);
  }

  function isUserInitiatedPlay(playAt) {
    if (!playAt || !lastInteractionAt) { return false; }
    if (lastAutoPlayAt && lastAutoPlayAt >= lastInteractionAt && playAt - lastAutoPlayAt <= 1500) { return false; }
    return lastInteractionAt >= playAt - USER_INTERACTION_LOOKBACK_MS && lastInteractionAt <= playAt + 100;
  }

  /** True when a pause recorded before/at leaveForeground belongs to the app-leave transition. */
  function isTransitionPause(now) {
    if (!lastPauseAt) { return false; }
    var delta = now - lastPauseAt;
    if (delta < 0 || delta > SLOW_TRANSITION_TOLERANCE_MS) { return false; }
    if (isUserInitiatedPause(lastPauseAt)) { return false; }
    if (delta <= TRANSITION_PAUSE_TOLERANCE_MS) { return true; }
    return !isUserInitiatedPause(lastPauseAt);
  }

  // Resigning active can be temporary. Remember intent without yielding the player,
  // starting recovery timers, or changing the audio owner.
  /** True from the moment native says the app is being left until it is active again. */
  bg.isLeaving = function () { return inBackgroundCycle || !!departure; };

  bg.prepareDeparture = function () {
    cancelPictureCheck();
    var video = currentVideo();
    var now = Date.now();
    var playing = !explicitlyPaused() && (isPlaying(video) ||
      (!!video && !video.ended && !isNativeFullscreen(video) && isTransitionPause(now)));
    departure = { video: video, key: videoKey(), playing: playing, at: now };
    if (playing && video) { startGapWatch(video, 'leaving'); } else { cancelGapWatch(); }
    return playing;
  };

  /**
   * Asked by Swift right after prepareDeparture(): may WebKit's own background pause be
   * skipped? Only for a video playing inline or in the miniplayer. PiP is exempt in WebKit
   * already, and fullscreen still goes through the recovery paths.
   */
  bg.canSkipBackgroundPause = function () {
    var video = currentVideo();
    return !!(video && departureMatches(video) && departure.playing && !video.ended &&
      !explicitlyPaused() && !handoffActive() && !isInPiP(video) && !isDroppingPiP() &&
      !isNativeFullscreen(video));
  };

  function departureMatches(video) {
    return !!departure && departure.video === video && departure.key === videoKey();
  }

  // Swallow lifecycle events before YouTube's listeners see them. Capture phase on window
  // and document; registered at document start, so before any listener YouTube adds later.
  //
  // Swallowed events NEVER open or change a background cycle. WebKit fires blur /
  // visibilitychange while the app is in the FOREGROUND too (e.g. right after returning from
  // another app); letting those open a cycle made a normal foreground pause look like the
  // background transition pause and auto-resume it for 8 s. Only leaveForeground() (native
  // willResignActive) starts a cycle and only enterForeground() (native didBecomeActive) ends it.
  function swallow(event) {
    try { event.stopImmediatePropagation(); } catch (e) {}
  }

  var SWALLOWED_EVENTS = ['visibilitychange', 'webkitvisibilitychange', 'pagehide', 'freeze', 'blur'];
  for (var i = 0; i < SWALLOWED_EVENTS.length; i++) {
    var type = SWALLOWED_EVENTS[i];
    try { window.addEventListener(type, swallow, true); } catch (e) {}
    try { document.addEventListener(type, swallow, true); } catch (e) {}
  }

  // ===========================================================================
  // 3. Pause safety net — if the main video pauses inside the transition window, try to
  //    play it again right away. The self-heal interval and native retries cover the rest.
  // ===========================================================================

  try {
    document.addEventListener('pause', function (event) {
      var target = event && event.target;
      if (!target || target.tagName !== 'VIDEO') { return; }
      if (target !== currentVideo()) { return; }

      if (target === internalPauseVideo && internalPauseAt && Date.now() - internalPauseAt <= STALL_PAUSE_GRACE_MS) {
        internalPauseAt = 0;
        internalPauseVideo = null;
        log('debug', 'stall-kick pause ignored ' + stateText());
        return;
      }

      lastPauseAt = Date.now();
      // A pause while in Picture-in-Picture comes from the floating PiP window's native
      // controls and is the user's, except while the app is being left (e.g. a screen lock).
      if (isInPiP(target) && !target.ended && !isDroppingPiP()) {
        if (interruptionAt && lastPauseAt - interruptionAt <= INTERRUPTION_PAUSE_MS) {
          log('debug', 'pause while in PiP -> audio interruption ' + pipText(target) + ' ' + stateText());
          return;
        }
        if (!isUserInitiatedPause(lastPauseAt) && !explicitlyPaused() && !handoffActive()) {
          // Going inactive: leaveForeground() resumes it, enterForeground() records it instead.
          if (!inBackgroundCycle && departureMatches(target) && departure.playing &&
              lastPauseAt - departure.at <= TRANSITION_WINDOW_MS) {
            departure.pipPause = true;
            log('info', 'PiP pause ' + String(lastPauseAt - departure.at) +
              ' ms after going inactive -> the system\'s ' + pipText(target) + ' ' + stateText());
            return;
          }
          if (inBackgroundCycle && wasPlaying && lastPauseAt - hiddenAt <= TRANSITION_PAUSE_TOLERANCE_MS) {
            log('info', 'PiP pause ' + String(lastPauseAt - hiddenAt) +
              ' ms after leaving -> the system\'s ' + pipText(target) + ' ' + stateText());
            tryPlay(target, 'pip-pause-net');
            return;
          }
        }
        markPauseIntent();
        pipPauseIntentAt = lastPauseAt;
        stopHealTimer();
        logAssumedPause('PiP', target, pipText(target));
        return;
      }
      // A pause observed in native fullscreen before departure may be a native
      // control press. There is no reliable DOM indication of its origin.
      if (!inBackgroundCycle && isNativeFullscreen(target) && !handoffActive() && !target.ended &&
          !isDroppingPiP()) {
        if (!explicitlyPaused() && !isUserInitiatedPause(lastPauseAt)) {
          if (returnGraceUntil && lastPauseAt <= returnGraceUntil) {
            returnGraceUntil = 0;
            log('debug', 'fullscreen pause just after returning to the app -> resuming');
            tryPlay(target, 'return-grace');
            return;
          }
          // Pulling down from the top makes the app inactive and iOS pauses the video.
          if (departureMatches(target) && departure.playing &&
              lastPauseAt - departure.at <= TRANSITION_PAUSE_TOLERANCE_MS) {
            departure.systemPause = true;
            log('info', 'fullscreen pause ' + String(lastPauseAt - departure.at) +
              ' ms after going inactive -> the system\'s ' + stateText());
            return;
          }
        }
        if (departure) { departure.systemPause = false; }
        markFullscreenPause(lastPauseAt);
        logAssumedPause('fullscreen', target);
        return;
      }
      if (isUserInitiatedPause(lastPauseAt)) {
        markPauseIntent();
        stopHealTimer();
        return;
      }
      if (explicitlyPaused()) {
        log('debug', 'pause after remote user pause -> respected ' + stateText());
        stopHealTimer();
        return;
      }
      if (handoffActive()) {
        log('debug', 'pause during handoff -> ignored by background.js ' + stateText());
        return;
      }
      if (!inBackgroundCycle && returnGraceUntil && lastPauseAt <= returnGraceUntil && !target.ended) {
        returnGraceUntil = 0;
        log('debug', 'pause just after returning to the app -> resuming');
        tryPlay(target, 'return-grace');
        return;
      }
      if (!inBackgroundCycle || !wasPlaying) { return; }
      var elapsed = lastPauseAt - hiddenAt;
      log('debug', 'pause during transition elapsed=' + String(elapsed) + ' ' + stateText());
      if (elapsed > TRANSITION_WINDOW_MS) {
        log('debug', 'pause after transition window -> treated as user pause');
        stopHealTimer();
        return;
      }

      tryPlay(target, 'pause-net');
    }, true);
  } catch (e) {
    log('warn', 'pause safety net failed: ' + e);
  }

  // ===========================================================================
  // 4. Native API
  // ===========================================================================

  // Lock-screen / Control Center remote commands (v0.5.2). Called by native
  // WebFallbackRemoteControl (web fallback) or NativeAudioHandoff (exclusive handoff). They
  // mark an explicit user intent so the transition-pause logic never overrides a remote press.
  bg.remotePause = function () {
    var video = currentVideo();
    markPauseIntent();
    log('info', 'remote pause intent latched ' + stateText());
    lastRemotePauseAt = Date.now();
    stopHealTimer();
    if (!video || video.ended) {
      log('info', 'remote pause -> no active video; explicit user pause recorded');
      return false;
    }
    var wasPlaying = isPlaying(video);
    if (!video.paused) {
      try { video.pause(); } catch (e) {
        log('warn', 'remote pause: video.pause() threw (' + e + ')');
        return false;
      }
    }
    log('info', 'remote pause -> ' + (wasPlaying ? 'paused video' : 'already paused') +
      ' (explicit user pause; transition undo disabled) ' + stateText());
    return true;
  };

  /**
   * Called from Swift when the headphones (or another external output) disconnect. While the
   * app is away this is a deliberate pause, so recovery must not restart it on the speaker.
   * On screen it only pauses: the fullscreen controls can resume without a tap the page sees,
   * and a recorded pause would then stop the audio on the next lock.
   */
  // Neither headphone loss nor a call records a pause on screen, so the settings recovery
  // in fullscreen.js has to be told not to restart playback.
  function cancelSettingsRecovery() {
    try {
      var fs = window.__onlyuFs;
      if (fs && typeof fs.cancelSettingsRecovery === 'function') { fs.cancelSettingsRecovery(); }
    } catch (e) {}
  }

  bg.routeLost = function (away) {
    cancelSettingsRecovery();
    // Returning from an inactive moment must not restart playback on the speaker.
    if (departure) { departure.playing = false; departure.systemPause = false; }
    var video = currentVideo();
    if (!video || video.ended) { return false; }
    if (away || inBackgroundCycle) { return bg.remotePause(); }
    returnGraceUntil = 0;
    if (video.paused) { return false; }
    try { video.pause(); } catch (e) {
      log('warn', 'route lost: video.pause() threw (' + e + ')');
      return false;
    }
    log('info', 'route lost -> paused video ' + stateText());
    return true;
  };

  bg.remotePlay = function () {
    var video = currentVideo();
    if (!video) {
      log('info', 'remote play -> no playable video ' + stateText());
      return false;
    }
    // Play after the end replays from the start.
    if (video.ended) {
      try { video.currentTime = 0; } catch (e) {
        log('warn', 'remote play: rewind threw (' + e + ')');
        return false;
      }
    }
    clearPauseIntent();
    interruptionAt = 0;
    returnGraceUntil = 0;
    // Taps made before this press say nothing about pauses that follow it.
    lastControlAt = 0;
    lastTapAt = 0;
    var ok = tryPlay(video, 'remote-play');
    if (ok) {
      // The user now wants playback, whatever the state was when the app was left. The
      // stall window restarts here; the system-pause window does not.
      if (inBackgroundCycle) { wasPlaying = true; }
      stallWatchFrom = Date.now();
      var t = Number(video.currentTime);
      stallLastTime = isFinite(t) ? t : 0;
      stallLastProgressAt = Date.now();
      stallLastKickAt = 0;
      if (inBackgroundCycle) { startHealTimer(); }
    }
    log('info', 'remote play -> ' + (ok ? 'play() called' : 'not started') + ' ' + stateText());
    return ok;
  };

  bg.remoteToggle = function () {
    var video = currentVideo();
    if (isPlaying(video)) { return bg.remotePause(); }
    return bg.remotePlay();
  };

  /** Lock-screen "previous" with nothing before this video: back to the start, playing. */
  bg.remoteRestart = function () {
    var video = currentVideo();
    if (!video) { return false; }
    if (!video.ended && !bg.remoteSeek(0)) { return false; }
    if (video.paused || video.ended) { return bg.remotePlay(); }
    clearPauseIntent();
    return true;
  };

  bg.remoteSeek = function (time) {
    var video = currentVideo();
    var target = Number(time);
    if (!video || !isFinite(target) || target < 0) { return false; }
    try {
      video.currentTime = target;
      stallLastTime = target;
      stallLastProgressAt = Date.now();
      stallLastKickAt = 0;
      log('info', 'remote seek -> t=' + target.toFixed(2) + ' ' + stateText());
      return true;
    } catch (e) {
      log('warn', 'remote seek threw (' + e + ')');
      return false;
    }
  };

  /**
   * Called from Swift on didEnterBackgroundNotification (immediately, then every 150 ms for
   * about 1 s). Only undoes a pause that belongs to the foreground→background transition;
   * a later user pause is respected.
   * Returns true when a play() call was issued. Every attempt is logged for diagnostics so a
   * failed background resume can be diagnosed from the diagnostics sheet.
   */
  bg.resume = function () {
    resumeAttempts += 1;
    var n = resumeAttempts;
    try {
      var video = currentVideo();
      var status;
      if (handoffActive()) { status = 'skip:handoff-active'; }
      else if (explicitlyPaused()) { status = 'skip:user-paused'; }
      else if (!inBackgroundCycle) { status = 'skip:not-in-cycle'; }
      else if (!wasPlaying) { status = 'skip:not-was-playing'; }
      else if (!hiddenAt || Date.now() - hiddenAt > TRANSITION_WINDOW_MS) { status = 'skip:window-expired'; }
      else if (!video) { status = 'skip:no-video'; }
      else if (video.ended) { status = 'skip:ended'; }
      else if (!video.paused) { status = 'skip:not-paused'; }
      else { status = tryPlay(video, 'resume#' + n) ? 'play-called' : 'skip:play-refused'; }

      if (status === 'play-called' || n <= 3 || n % 4 === 0) {
        log('debug', 'resume#' + n + ': ' + status + ' ' + stateText());
      }
      return status === 'play-called';
    } catch (e) {
      log('warn', 'resume#' + n + ': threw (' + e + ')');
      return false;
    }
  };

  /**
   * Called from Swift when an audio-session interruption begins. Returns whether playback
   * should resume afterwards. WebKit's own pause can reach the page before or after this call,
   * so a very recent pause the user did not make still counts as playing.
   */
  bg.interruptionBegan = function () {
    cancelSettingsRecovery();
    try {
      logAfterAssumedPause('an audio interruption arrived');
      var now = Date.now();
      interruptionAt = now;
      if (handoffActive()) { return handoffIsPlaying(); }
      var video = currentVideo();
      if (isPlaying(video)) { return true; }
      if (!video || video.ended || !lastPauseAt || now - lastPauseAt > INTERRUPTION_PAUSE_MS ||
          isUserInitiatedPause(lastPauseAt)) { return false; }
      if (pipPauseIntentAt && pipPauseIntentAt === lastPauseAt) { clearPauseIntent(); }
      return !explicitlyPaused();
    } catch (e) { return false; }
  };

  /** True while the main video is actively playing. */
  bg.isPlaying = function () {
    try {
      if (handoffActive()) { return handoffIsPlaying(); }
      return isPlaying(currentVideo());
    } catch (e) { return false; }
  };

  /**
   * Called from Swift after an audio-session interruption ends with `.shouldResume`,
   * and only if `interruptionBegan()` returned true.
   */
  bg.resumeAfterInterruption = function () {
    try {
      interruptionAt = 0;
      if (handoffActive() || explicitlyPaused()) { return false; }
      var video = currentVideo();
      if (!video || isPlaying(video) || video.ended) { return false; }
      return tryPlay(video, 'interruption');
    } catch (e) {
      return false;
    }
  };

  bg.hasPlayableVideo = function () {
    var video = currentVideo();
    return !!video && !video.ended;
  };
  bg.isExplicitlyPaused = explicitlyPaused;

  // The next video of a queue or autoplay starts off screen, long after the app was left. It
  // gets its own window, because the system pauses a new video there just like at departure.
  var endedInCycle = false;
  var leavingKey = '';
  document.addEventListener('ended', function (event) {
    if (event.target === currentVideo()) { endedInCycle = inBackgroundCycle; leavingKey = ''; }
  }, true);
  /** Native is about to load another video (lock-screen next / previous, queue). */
  bg.expectNextVideo = function () {
    clearPauseIntent();
    interruptionAt = 0;
    returnGraceUntil = 0;
    lastControlAt = 0;
    lastTapAt = 0;
    endedInCycle = inBackgroundCycle;
    // The old video can report `playing` again before the page has navigated.
    leavingKey = videoKey();
    return endedInCycle;
  };
  document.addEventListener('playing', function (event) {
    if (!endedInCycle || event.target !== currentVideo() || event.target.paused) { return; }
    if (leavingKey && videoKey() === leavingKey) { return; }
    endedInCycle = false;
    if (!inBackgroundCycle || explicitlyPaused() || handoffActive()) { return; }
    var now = Date.now();
    wasPlaying = true;
    hiddenAt = now;
    stallWatchFrom = now;
    stallLastTime = Number(event.target.currentTime) || 0;
    stallLastProgressAt = now;
    stallLastKickAt = 0;
    startHealTimer();
    log('debug', 'next video started in the background ' + stateText());
  }, true);
  document.addEventListener('play', function (event) {
    if (event.target !== currentVideo() || !explicitlyPaused() || clearAssumedPause()) { return; }
    if (clearPauseForFullscreenPlay(event.target)) { return; }
    if (!inBackgroundCycle && !handoffActive() && isUserInitiatedPlay(Date.now())) {
      clearPauseIntent();
      log('debug', 'user-initiated play cleared pause intent');
    }
  }, true);
  document.addEventListener('playing', function (event) {
    if (event.target !== currentVideo() || event.target.paused || !explicitlyPaused()) { return; }
    if (clearAssumedPause()) { return; }
    if (isInPiP(event.target)) {
      clearPauseIntent();
      log('debug', 'playing while in PiP cleared pause intent');
      return;
    }
    if (!inBackgroundCycle && !handoffActive() && isUserInitiatedPlay(Date.now())) {
      clearPauseIntent();
      log('debug', 'user-initiated playing cleared pause intent');
      return;
    }
    // A late play() from a transition or interruption must not cancel user intent.
    log('warn', 'unexpected playing while user-paused -> pausing');
    try { event.target.pause(); } catch (e) {}
  }, true);

  post({ type: 'scriptInstalled', script: 'background', version: VERSION });
})();
