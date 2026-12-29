// Node harness for Onlyu/Scripts/native-audio.js (native AVPlayer handoff spike).
// Run: node scripts/tests/native-audio.test.mjs Onlyu/Scripts/native-audio.js
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
const messages = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const logs = () => messages.filter((m) => m.type === 'log').map((m) => m.message);
const native = (action) => messages.filter((m) => m.type === 'nativeAudio' && m.action === action);
const hasLog = (text) => logs().some((m) => m.includes(text));

class FakeVideo {
  constructor() {
    this.tagName = 'VIDEO';
    this.paused = false;
    this.ended = false;
    this.currentTime = 12.5;
    this.duration = 600;
    this.playbackRate = 1;
    this.muted = false;
    this.playCalls = 0;
    this.pauseCalls = 0;
  }
  play() {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.pauseCalls += 1;
    this.paused = true;
  }
}

const video = new FakeVideo();
globalThis.window = globalThis;
globalThis.top = globalThis;
globalThis.location = { hostname: 'm.youtube.com', pathname: '/watch', href: 'https://m.youtube.com/watch?v=VIDEO1' };
globalThis.__onlyuRole = 'watch';
globalThis.window.webkit = {
  messageHandlers: { onlyu: { postMessage: (message) => messages.push(message) } }
};
globalThis.document = {
  querySelector(sel) {
    return String(sel).includes('video') ? video : null;
  }
};
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { userAgent: 'TestAgent/1.0' }
});

const playerResponse = {
  videoDetails: { videoId: 'VIDEO1', title: 'Test Video', author: 'Test Channel', lengthSeconds: '600' },
  streamingData: {
    adaptiveFormats: [
      { itag: 137, mimeType: 'video/mp4; codecs="avc1"', bitrate: 2000000, url: 'https://example/video' },
      { itag: 141, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 256000, url: 'https://example/audio141?n=abc' },
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, url: 'https://example/audio140?n=abc' },
      { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 150000, url: 'https://example/audio251' },
      { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 48000, signatureCipher: 's=abc' }
    ]
  }
};
globalThis.fetch = async (url) => {
  assert.ok(String(url).includes('youtubei/v1/player'));
  return {
    clone() {
      return { json: () => Promise.resolve(playerResponse) };
    }
  };
};

vm.runInThisContext(code, { filename: 'native-audio.js' });

// --- Install / passive? --------------------------------------------------------
assert.ok(messages.some((m) => m.type === 'scriptInstalled' && m.script === 'native-audio' && m.version === '0.2.12-spike'), 'scriptInstalled posted');
assert.ok(hasLog('fetch hook installed'), 'fetch hook installed');
const api = window.__onlyuNativeAudio;
assert.ok(api && api.spike === true, '__onlyuNativeAudio exposed');
assert.equal(typeof window.__onlyuHandoff.active, 'function', '__onlyuHandoff shim exposed');

// --- 1. Capture player response via fetch, pick best direct audio/mp4 URL -------
await window.fetch('https://www.youtube.com/youtubei/v1/player?key=test');
await sleep(20);
assert.ok(hasLog('formats video=VIDEO1 via=fetch'), 'format summary logged');
assert.ok(hasLog('140:audio/mp4:128000:url=1:sig=0:n=1'), 'audio formats logged');
assert.equal(native('candidate').length, 1, 'one candidate posted');
const cand = native('candidate')[0];
assert.equal(cand.videoId, 'VIDEO1');
assert.equal(cand.itag, 140, 'picks preferred <=160kbps audio/mp4');
assert.equal(cand.url, 'https://example/140'.replace('/140', '/audio140?n=abc'));
assert.equal(cand.mimeType, 'audio/mp4; codecs="mp4a.40.2"');
assert.equal(cand.bitrate, 128000);
assert.equal(cand.duration, 600);
assert.equal(cand.title, 'Test Video');
assert.equal(cand.channel, 'Test Channel', 'channel metadata forwarded for Now Playing');
assert.equal(cand.hasN, true, 'n parameter flagged');
assert.equal(cand.userAgent, 'TestAgent/1.0');
assert.equal(native('candidate').length, 1, 'duplicate fetch response ignored');
await window.fetch('https://www.youtube.com/youtubei/v1/player?key=test');
await sleep(20);
assert.equal(native('candidate').length, 1, 'duplicate candidate not re-posted');

// --- 2. Initial player response setter path (new video) -----------------------
window.__onlyuNativeAudio.setPrepared(false); // real browser property is created at runtime
const initialResponse = {
  videoDetails: { videoId: 'VIDEO2', title: 'Second', lengthSeconds: '300' },
  streamingData: {
    hlsManifestUrl: 'https://example/hls-secret-address',
    adaptiveFormats: [
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, url: 'https://example/audio2' }
    ]
  }
};
window.ytInitialPlayerResponse = initialResponse;
assert.equal(native('candidate').length, 2, 'ytInitialPlayerResponse setter inspected');
assert.ok(hasLog('page formats video=VIDEO1 via=fetch hls=0 '), 'a response without its own stream is logged');
assert.ok(hasLog('page formats video=VIDEO2 via=ytInitial-set hls=1 '), 'a response with its own stream is logged');
assert.ok(!logs().some((m) => m.includes('hls-secret-address')), 'the stream address is never logged');
const cand2 = native('candidate')[1];
assert.equal(cand2.videoId, 'VIDEO2');
assert.equal(cand2.itag, 140);

// --- 3. Sync posts state; handoff shim active when prepared -------------------
// point location and sync at VIDEO2
globalThis.location.href = 'https://m.youtube.com/watch?v=VIDEO2';
video.currentTime = 33;
video.paused = false;
await sleep(300);
const syncs = native('sync');
assert.ok(syncs.length >= 1, 'sync messages posted');
const lastSync = syncs[syncs.length - 1];
assert.equal(lastSync.videoId, 'VIDEO2');
assert.equal(lastSync.playing, true);
assert.ok(Math.abs(lastSync.time - 33) < 1.0);
assert.equal(api.active(), false, 'not prepared initially');
window.__onlyuNativeAudio.setPrepared(true);
assert.equal(api.status().prepared, true, 'prepared once native signals it');
assert.equal(api.active(), false, 'prepared alone is not an active handoff');
assert.equal(window.__onlyuHandoff.active(), false, 'background.js not suppressed before a handoff');
assert.equal(window.__onlyuHandoff.isPlaying(), true, 'isPlaying reports web playing');
video.currentTime = 33.25;
video.paused = false;
video.muted = false;
window.__onlyuHandoff.onLeaveForeground(true);
assert.ok(hasLog('hook LEAVE wasPlaying=true prepared=1'), 'leave hook log');
assert.equal(api.active(), true, 'handoff active once the page yields');
assert.equal(window.__onlyuHandoff.active(), true, 'background.js suppression shim active while yielded');
const starts = native('handoffStart');
assert.equal(starts.length, 1, 'handoffStart posted on leaving foreground');
const start = starts[0];
assert.equal(start.videoId, 'VIDEO2');
assert.ok(Math.abs(start.time - 33.25) < 0.01, 'handoffStart carries the exact web clock');
assert.equal(start.playing, true);
assert.equal(start.rate, 1);
assert.equal(video.muted, true, 'web video muted while native plays');
assert.equal(video.paused, true, 'web video paused while native plays');
assert.ok(hasLog('handoff yield time=33.25'), 'yield logged');
assert.equal(api.status().handoffPending, true, 'yield pending until native accepts');

// --- 4. handoffReturn seeks, restores mute and resumes the web video ----------
api.handoffAccepted({ videoId: 'VIDEO2', prepared: true });
assert.equal(api.status().handoffPending, false, 'native acknowledgement clears pending');
assert.equal(api.status().handoffConfirmed, true, 'native acknowledgement confirms handoff');
video.currentTime = 90;
video.paused = true;
video.playbackRate = 1;
api.handoffReturn({ time: 42.5, playing: true, rate: 1.5 });
await sleep(20);
assert.ok(Math.abs(video.currentTime - 42.5) <= 0.05, 'video seeked to native clock');
assert.equal(video.paused, false, 'video resumed');
assert.equal(video.muted, false, 'web video unmuted on handoffReturn');
assert.equal(video.playbackRate, 1.5, 'rate applied');
assert.ok(hasLog('handoffReturn time=42.50 playing=1'), 'handoffReturn logged');
assert.equal(native('handoffStart').length, 1, 'no extra handoffStart on return');
window.__onlyuHandoff.onEnterForeground(true);
assert.ok(hasLog('hook ENTER wasPlaying=true'), 'enter hook log');
assert.equal(api.active(), false, 'handoff inactive after entering foreground');

// A previously-muted web video stays muted after handoffReturn.
video.muted = true;
video.paused = false;
video.currentTime = 50;
window.__onlyuHandoff.onLeaveForeground(true);
assert.equal(native('handoffStart').length, 2, 'second handoffStart posted');
api.handoffReturn({ time: 51, playing: true, rate: 1 });
await sleep(10);
assert.equal(video.muted, true, 'prior mute state restored');
assert.equal(video.paused, false);
video.muted = false;

// Leaving the foreground while the web video is paused must not yield/mute it; the page
// answers `handoffSkip` so native cancels its fallback unmute.
video.paused = true;
window.__onlyuHandoff.onLeaveForeground(false);
assert.equal(native('handoffStart').length, 2, 'paused video does not post handoffStart');
assert.equal(native('handoffSkip').length, 1, 'paused video posts handoffSkip');
assert.equal(native('handoffSkip')[0].playing, false);
assert.equal(video.muted, false, 'paused video not muted');

// --- 4b. Lock races preparation (build 41): do NOT yield until native is ready ------
// Device log 16:28 (build 40): yielding at leave while the AVPlayerItem was still `.unknown`
// left both sources silent for ~2 s and the web clock froze after the abort. The page now
// keeps the web video playing and yields only when native reports prepared=true.
api.setPrepared(false, 'not-ready-yet');
video.paused = false;
video.muted = false;
video.currentTime = 60;
window.__onlyuHandoff.onLeaveForeground(true);
assert.equal(native('handoffStart').length, 2, 'no yield before native is prepared');
assert.equal(video.paused, false, 'web video keeps playing while native prepares');
assert.equal(video.muted, false, 'web video stays unmuted while native prepares');
assert.equal(api.active(), false, 'handoff not active while native is not ready');
assert.equal(window.__onlyuHandoff.active(), false, 'old web path stays in control while native prepares');
assert.ok(hasLog('handoff pending native readiness; web stays playing'), 'pending readiness logged');
assert.equal(api.status().pendingYieldVideoId, 'VIDEO2', 'pending yield remembers the video');
// The item becomes ready while still backgrounded: now yield at the live web clock.
video.currentTime = 61.5;
api.setPrepared(true);
assert.equal(native('handoffStart').length, 3, 'yield posted once native is prepared');
assert.ok(Math.abs(native('handoffStart')[2].time - 61.5) < 0.01, 'deferred handoffStart has exact clock');
assert.equal(video.paused, true, 'web video paused only once native is ready');
assert.equal(video.muted, true, 'web video muted only once native is ready');
assert.equal(api.active(), true, 'handoff active after readiness-gated yield');
assert.equal(window.__onlyuHandoff.active(), true, 'old web path suppressed while page yielded');
api.handoffReturn({ time: 62, playing: true, rate: 1 });
await sleep(10);
assert.equal(video.muted, false, 'mute restored after raced handoff returns');
assert.equal(video.paused, false, 'playback resumed after raced handoff returns');
assert.ok(Math.abs(video.currentTime - 62) <= 0.05, 'seeked to native clock after raced handoff');
assert.equal(api.active(), false, 'handoff inactive after return');

// --- 4b-ii. native never becomes ready: abort returns without pausing the web video ------
api.setPrepared(false, 'never-ready');
video.paused = false;
video.muted = false;
video.currentTime = 70;
const startsBeforeNeverReady = native('handoffStart').length;
const playCallsBeforeNeverReady = video.playCalls;
window.__onlyuHandoff.onLeaveForeground(true);
assert.equal(native('handoffStart').length, startsBeforeNeverReady, 'no yield for a never-ready player');
api.setPrepared(false, 'handoff-not-ready');
api.handoffReturn({ time: 70, playing: true, rate: 1 });
await sleep(10);
assert.equal(video.paused, false, 'web video never paused during the pending handoff');
assert.equal(video.muted, false, 'web video never muted during the pending handoff');
assert.equal(video.playCalls, playCallsBeforeNeverReady, 'no extra play() needed after abort');
assert.equal(api.status().pendingYieldVideoId, '', 'pending yield cleared by abort');
assert.ok(hasLog('handoffReturn (no yield)'), 'abort return logged as no-yield');
window.__onlyuHandoff.onEnterForeground(true);

// --- 4c. handoffReturn without a yield must not disturb playback --------------
video.currentTime = 77;
video.paused = false;
video.muted = false;
const playCallsBeforeNoYield = video.playCalls;
api.handoffReturn({ time: 5, playing: false, rate: 0.5 });
await sleep(10);
assert.equal(video.currentTime, 77, 'no-yield handoffReturn does not seek');
assert.equal(video.paused, false, 'no-yield handoffReturn does not pause');
assert.equal(video.playCalls, playCallsBeforeNoYield, 'no-yield handoffReturn does not call play');
assert.ok(hasLog('handoffReturn (no yield)'), 'no-yield return logged');

api.setPrepared(false, 'stopped');
assert.equal(api.active(), false, 'inactive after setPrepared false');
assert.equal(window.__onlyuHandoff.active(), false);

// --- 5. No direct URL -> warning, no candidate ---------------------------------
const noUrlResponse = {
  videoDetails: { videoId: 'VIDEO3', title: 'No URL', lengthSeconds: '100' },
  streamingData: {
    serverAbrStreamingUrl: 'https://example/sabr',
    adaptiveFormats: [
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, signatureCipher: 's=abc' }
    ]
  }
};
await window.fetch('https://www.youtube.com/youtubei/v1/player?key=test2').catch(() => {});
globalThis.__onlyuRole = 'watch';
window.ytInitialPlayerResponse = noUrlResponse;
assert.ok(hasLog('no direct audio URL for video=VIDEO3'), 'no-url case logged');
assert.equal(native('candidate').filter((c) => c.videoId === 'VIDEO3').length, 0, 'no candidate without direct url');
assert.equal(native('altRequest').length, 0, 'no alternate client request when the response is SABR-only');

// --- 5b. A response with no direct URL must never count as a handoff candidate ----
globalThis.location.href = 'https://m.youtube.com/watch?v=VIDEO3';
await sleep(320); // let syncTick process the video change
api.setPrepared(false, 'no-player');
video.paused = false;
video.muted = false;
const startsBeforeNoUrlLeave = native('handoffStart').length;
window.__onlyuHandoff.onLeaveForeground(true);
assert.equal(native('handoffStart').length, startsBeforeNoUrlLeave, 'no handoffStart without a posted candidate');
assert.equal(video.paused, false, 'no-url leave does not pause the web video');
assert.equal(video.muted, false, 'no-url leave does not mute the web video');
assert.equal(window.__onlyuHandoff.active(), false, 'no-url leave does not suppress background.js');
assert.ok(hasLog('handoff not armed (no native candidate)'), 'no-candidate fallback logged');

// --- 5c. Handoff is a confirmed transaction with page-side rollback --------------
const directResponse = {
  videoDetails: { videoId: 'VIDEO5', title: 'Direct', lengthSeconds: '300' },
  streamingData: {
    adaptiveFormats: [
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, url: 'https://example/audio5' }
    ]
  }
};
globalThis.location.href = 'https://m.youtube.com/watch?v=VIDEO5';
window.ytInitialPlayerResponse = directResponse;
await sleep(320);
assert.equal(api.status().candidatePostedVideoId, 'VIDEO5', 'posted candidate recorded for VIDEO5');
api.setPrepared(true, 'ready-for-transaction', 'VIDEO5'); // build 41: yield requires readiness
const handoffStartsFor5 = () => native('handoffStart').filter((m) => m.videoId === 'VIDEO5');

// Rejection -> immediate rollback to the web player.
video.paused = false;
video.muted = false;
video.currentTime = 20;
window.__onlyuHandoff.onLeaveForeground(true);
assert.equal(handoffStartsFor5().length, 1, 'VIDEO5 yields with a posted candidate');
assert.equal(video.paused, true, 'provisional yield pauses web video');
assert.equal(api.status().handoffPending, true, 'yield waits for native acknowledgement');
api.handoffRejected({ videoId: 'VIDEO5', reason: 'video-mismatch' });
await sleep(10);
assert.equal(video.paused, false, 'rejection restores playback');
assert.equal(video.muted, false, 'rejection restores mute state');
assert.equal(api.active(), false, 'rejection clears active handoff');
assert.equal(window.__onlyuHandoff.active(), false, 'background.js no longer suppressed after rejection');

// Ack timeout -> rollback even if native never answers.
video.paused = false;
video.muted = true; // previously muted must stay muted after rollback
window.__onlyuHandoff.onLeaveForeground(true);
assert.equal(handoffStartsFor5().length, 2, 'second VIDEO5 yield posted');
assert.equal(api.status().handoffPending, true, 'second yield pending');
await sleep(800);
assert.equal(video.paused, false, 'ack timeout restores playback');
assert.equal(video.muted, true, 'ack timeout restores prior muted state');
assert.equal(api.active(), false, 'ack timeout clears active handoff');
assert.ok(hasLog('handoff ack timeout'), 'ack timeout logged');
video.muted = false;

// Accepted handoff stays yielded until native returns it.
video.paused = false;
window.__onlyuHandoff.onLeaveForeground(true);
assert.equal(handoffStartsFor5().length, 3, 'third VIDEO5 yield posted');
api.handoffAccepted({ videoId: 'VIDEO5', prepared: false });
assert.equal(api.status().handoffPending, false, 'accepted clears pending');
assert.equal(api.status().handoffConfirmed, true, 'accepted marks confirmed');
assert.equal(video.paused, true, 'accepted yield stays paused');
await sleep(800);
assert.equal(video.paused, true, 'accepted yield is not rolled back by ack timeout');
api.handoffReturn({ time: 22, playing: true, rate: 1 });
await sleep(10);
assert.equal(video.paused, false, 'accepted handoff returned to web video');
assert.equal(video.muted, false, 'accepted handoff restored mute');
assert.equal(api.active(), false, 'accepted handoff inactive after return');

// Returning to the foreground with an unreturned yield must never strand the player.
video.paused = false;
window.__onlyuHandoff.onLeaveForeground(true);
assert.equal(video.paused, true, 'yield before forced return');
window.__onlyuHandoff.onEnterForeground(true);
assert.equal(video.paused, false, 'enterForeground rollback resumes stranded web video');
assert.equal(video.muted, false, 'enterForeground rollback restores mute');
assert.equal(api.active(), false, 'enterForeground rollback clears active handoff');
assert.ok(hasLog('enter foreground with unreturned yield'), 'foreground rollback logged');

// --- 5d. Leaving in Picture-in-Picture tells native at once; the page keeps the audio ---
// Without the skip, native waited 1.8 s and then marked the video unprepared until reload.
{
  const skips = () => native('handoffSkip').filter((m) => m.videoId === 'VIDEO5');
  const startsBefore = handoffStartsFor5().length;
  video.webkitPresentationMode = 'picture-in-picture';
  video.paused = false;
  video.muted = false;

  // A yield left waiting for native must not fire later, while PiP is playing.
  video.webkitPresentationMode = 'inline';
  api.setPrepared(false, 'not-ready-yet');
  window.__onlyuHandoff.onLeaveForeground(true);
  assert.equal(api.status().pendingYieldVideoId, 'VIDEO5', 'yield waits for readiness');
  video.webkitPresentationMode = 'picture-in-picture';
  window.__onlyuHandoff.onLeaveForeground(true);
  assert.equal(skips().length, 1, 'PiP leave posts handoffSkip');
  assert.equal(skips()[0].reason, 'pip');
  assert.equal(api.status().pendingYieldVideoId, '', 'PiP leave drops a waiting yield');
  api.setPrepared(true, '', 'VIDEO5');
  assert.equal(handoffStartsFor5().length, startsBefore, 'native readiness does not take audio from PiP');
  assert.equal(video.paused, false, 'PiP video keeps playing');
  assert.equal(video.muted, false, 'PiP video keeps its sound');
  window.__onlyuHandoff.onEnterForeground(true);

  // Native re-sends prepared on return after an aborted handoff; the next lock must hand off.
  video.webkitPresentationMode = 'inline';
  api.setPrepared(false, 'handoff-no-page-start');
  api.handoffReturn({ videoId: 'VIDEO5', time: 30, playing: true, rate: 1 });
  api.setPrepared(true, 'returned', 'VIDEO5');
  assert.equal(handoffStartsFor5().length, startsBefore, 'prepared in the foreground does not yield');
  window.__onlyuHandoff.onEnterForeground(true);
  window.__onlyuHandoff.onLeaveForeground(true);
  assert.equal(handoffStartsFor5().length, startsBefore + 1, 'the next lock hands off normally');
  api.handoffRejected({ videoId: 'VIDEO5', reason: 'test-done' });
  await sleep(10);
}

// --- 5e. Native reached the end: the web video plays out its last moment so `ended` fires ---
{
  video.webkitPresentationMode = 'inline';
  video.paused = false; video.muted = false; video.ended = false; video.duration = 300;
  api.setPrepared(true, '', 'VIDEO5');
  window.__onlyuHandoff.onLeaveForeground(true);
  api.handoffAccepted({ videoId: 'VIDEO5', prepared: true });
  const ends = () => messages.filter((m) => m.type === 'player' && m.event === 'ended');
  api.handoffReturn({ videoId: 'VIDEO5', time: 300, playing: true, rate: 1, finish: true });
  assert.equal(video.paused, false, 'web video finishes the video');
  assert.ok(video.currentTime >= 299 && video.currentTime < 300, 'just before the end');
  await sleep(2700);
  assert.deepEqual(ends().map((m) => m.videoId), ['VIDEO5'], 'reports the end itself if the page never does');
  // Normal case: the page's own `ended` arrives, so nothing extra is reported.
  window.__onlyuHandoff.onEnterForeground(true);
  api.setPrepared(true, '', 'VIDEO5');
  window.__onlyuHandoff.onLeaveForeground(true);
  api.handoffAccepted({ videoId: 'VIDEO5', prepared: true });
  api.handoffReturn({ videoId: 'VIDEO5', time: 300, playing: true, rate: 1, finish: true });
  video.ended = true; video.paused = true;
  await sleep(2700);
  assert.equal(ends().length, 1, 'no duplicate end');
  video.ended = false;
}

// While the native player plays nothing is synced, but a change of video still is; after it, at once.
{
  await sleep(600);
  let active = true;
  window.__onlyuNativePlayer = { isActive: () => active };
  await sleep(300);
  const before = native('sync').length;
  const changes = native('videoChanged').length;
  video.paused = !video.paused;
  await sleep(1100);
  assert.equal(native('sync').length, before, 'no sync under the native player');
  globalThis.location.href = 'https://m.youtube.com/watch?v=VIDEO77';
  await sleep(300);
  assert.equal(native('videoChanged').length, changes + 1, 'a change of video is still told');
  active = false;
  await sleep(300);
  assert.ok(native('sync').length > before, 'synced again after the hand-back');
  delete window.__onlyuNativePlayer;
}

// Kill switch: window.__onlyuDisableNativeAudio must make the spike passive.
{
  const posts = [];
  const ctx = { console };
  ctx.window = ctx;
  ctx.top = ctx;
  ctx.location = { hostname: 'm.youtube.com', pathname: '/watch', href: 'https://m.youtube.com/watch?v=VIDEO4' };
  ctx.__onlyuRole = 'watch';
  ctx.__onlyuDisableNativeAudio = true;
  ctx.webkit = { messageHandlers: { onlyu: { postMessage: (m) => posts.push(m) } } };
  ctx.setInterval = () => 0;
  ctx.setTimeout = () => 0;
  vm.runInNewContext(code, ctx);
  assert.equal(posts.filter((p) => p.type === 'nativeAudio').length, 0, 'no nativeAudio posts when disabled');
  assert.equal(ctx.__onlyuNativeAudio.active(), false, 'passive api when disabled');
}

// The sync tick registers with page-idle.js when it is there.
{
  const registered = [];
  const ctx = { console };
  ctx.window = ctx;
  ctx.top = ctx;
  ctx.location = { hostname: 'm.youtube.com', pathname: '/watch', href: 'https://m.youtube.com/watch?v=VIDEO5' };
  ctx.__onlyuRole = 'watch';
  ctx.__onlyuPage = { every: (fn, ms) => registered.push(ms) };
  ctx.document = { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], documentElement: null };
  ctx.setInterval = () => { throw new Error('setInterval used although page-idle is present'); };
  ctx.setTimeout = () => 0;
  ctx.addEventListener = () => {};
  vm.runInNewContext(code, ctx);
  assert.deepEqual(registered, [250]);
}

console.log('native-audio spike harness: all assertions passed');
process.exit(0);
