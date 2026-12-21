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
  videoDetails: { videoId: 'VIDEO1', title: 'Test Video', lengthSeconds: '600' },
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
assert.ok(messages.some((m) => m.type === 'scriptInstalled' && m.script === 'native-audio' && m.version === '0.1.0-spike'), 'scriptInstalled posted');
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
    adaptiveFormats: [
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, url: 'https://example/audio2' }
    ]
  }
};
window.ytInitialPlayerResponse = initialResponse;
assert.equal(native('candidate').length, 2, 'ytInitialPlayerResponse setter inspected');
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
assert.equal(api.active(), true, 'active once prepared');
assert.equal(window.__onlyuHandoff.active(), true, 'background.js suppression shim active');
assert.equal(window.__onlyuHandoff.isPlaying(), true, 'isPlaying reports web playing');
window.__onlyuHandoff.onLeaveForeground(true);
assert.ok(hasLog('hook LEAVE wasPlaying=true prepared=1'), 'leave hook log');
window.__onlyuHandoff.onEnterForeground(true);
assert.ok(hasLog('hook ENTER wasPlaying=true'), 'enter hook log');

// --- 4. handoffReturn seeks and resumes the web video -------------------------
video.currentTime = 90;
video.paused = true;
video.playbackRate = 1;
api.handoffReturn({ time: 42.5, playing: true, rate: 1.5 });
await sleep(20);
assert.ok(Math.abs(video.currentTime - 42.5) <= 0.05, 'video seeked to native clock');
assert.equal(video.paused, false, 'video resumed');
assert.equal(video.playbackRate, 1.5, 'rate applied');
assert.ok(hasLog('handoffReturn time=42.50 playing=1'), 'handoffReturn logged');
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
assert.equal(native('altRequest').length, 1, 'alternate client request posted when captured response is SABR-only');
assert.equal(native('altRequest')[0].videoId, 'VIDEO3');
assert.ok(hasLog('altRequest posted video=VIDEO3'), 'alt request logged');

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

console.log('native-audio spike harness: all assertions passed');
process.exit(0);
