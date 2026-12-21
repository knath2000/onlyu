// Node harness for Onlyu/Scripts/audio-handoff.js (feasibility spike, docs/USERSCRIPTS.md §2b).
// Run: node scripts/tests/audio-handoff.test.mjs Onlyu/Scripts/audio-handoff.js
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
const messages = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const logs = () => messages.filter((m) => m.type === 'log').map((m) => m.message);
const hasLog = (text) => logs().some((m) => m.includes(text));

class Emitter {
  constructor() {
    this._listeners = {};
  }
  addEventListener(type, fn) {
    (this._listeners[type] ||= []).push(fn);
  }
  removeEventListener(type, fn) {
    this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn);
  }
  dispatch(type, extra = {}) {
    const event = { type, target: this, ...extra };
    for (const fn of [...(this._listeners[type] || [])]) { fn(event); }
    return event;
  }
}

// --- Fake MSE -----------------------------------------------------------------
const blobMap = new Map();
let blobSeq = 0;

class SourceBuffer extends Emitter {
  constructor(ms, type) {
    super();
    this.ms = ms;
    this.type = type;
    this.timestampOffset = 0;
    this.appendWindowStart = 0;
    this.appendWindowEnd = Infinity;
    this.mode = 'segments';
    this.updating = false;
    this.appended = [];
    this.removed = [];
    this.aborted = 0;
  }
  appendBuffer(data) {
    if (this.updating) { throw new Error('InvalidStateError: SourceBuffer is updating'); }
    this.updating = true;
    let copy;
    if (data instanceof ArrayBuffer) { copy = data.slice(0); }
    else { copy = data.buffer.slice(data.byteOffset || 0, (data.byteOffset || 0) + data.byteLength); }
    this.appended.push(copy);
    setTimeout(() => {
      this.updating = false;
      this.dispatch('updateend');
    }, 0);
  }
  remove(start, end) {
    if (this.updating) { throw new Error('InvalidStateError: SourceBuffer is updating'); }
    this.updating = true;
    this.removed.push([start, end]);
    setTimeout(() => {
      this.updating = false;
      this.dispatch('updateend');
    }, 0);
  }
  abort() {
    this.aborted += 1;
    this.updating = false;
    this.dispatch('abort');
  }
}

class MediaSource extends Emitter {
  constructor() {
    super();
    this.readyState = 'closed';
    this._sbs = [];
  }
  addSourceBuffer(type) {
    if (this.readyState !== 'open') { throw new Error('InvalidStateError: MediaSource not open'); }
    const sb = new SourceBuffer(this, type);
    this._sbs.push(sb);
    return sb;
  }
  static isTypeSupported() { return true; }
}
class ManagedSourceBuffer extends SourceBuffer {}
class ManagedMediaSource extends MediaSource {
  addSourceBuffer(type) {
    if (this.readyState !== 'open') { throw new Error('InvalidStateError: MediaSource not open'); }
    const sb = new ManagedSourceBuffer(this, type);
    this._sbs.push(sb);
    return sb;
  }
}

// --- Fake media elements ------------------------------------------------------
class FakeHTMLMediaElement extends Emitter {
  constructor(tagName, isMain) {
    super();
    this.tagName = tagName;
    this._isMain = isMain;
    this._src = '';
    this.currentSrc = '';
    this.paused = true;
    this.ended = false;
    this.muted = false;
    this.volume = 1;
    this.currentTime = 0;
    this.duration = 600;
    this.playbackRate = 1;
    this.readyState = 4;
    this.seeking = false;
    this.playCalls = 0;
    this.pauseCalls = 0;
    this.parentNode = null;
    this.videoTracks = [];
    this.audioTracks = [{}];
    this.classList = { contains: (c) => tagName === 'VIDEO' && isMain && c === 'html5-main-video' };
    this.closest = (sel) => (tagName === 'VIDEO' && isMain && sel.includes('movie_player') ? {} : null);
  }
  get src() { return this._src; }
  set src(value) {
    this._src = value;
    this.currentSrc = value;
    const ms = blobMap.get(value);
    if (ms && ms.readyState === 'closed') {
      setTimeout(() => {
        ms.readyState = 'open';
        ms.dispatch('sourceopen');
      }, 0);
    }
    if (this.tagName === 'VIDEO') {
      for (const fn of document._listeners.loadstart || []) {
        fn({ type: 'loadstart', target: this });
      }
    }
  }
  play() {
    this.playCalls += 1;
    if (this.ended) { return Promise.reject(new Error('NotSupportedError: ended')); }
    this.paused = false;
    this.dispatch('play');
    return Promise.resolve().then(() => {
      this.dispatch('playing');
    });
  }
  pause() {
    this.pauseCalls += 1;
    if (!this.paused) {
      this.paused = true;
      this.dispatch('pause');
    }
  }
  removeAttribute() {}
  load() {}
}
class FakeVideo extends FakeHTMLMediaElement {
  constructor() { super('VIDEO', true); }
}
class FakeAudio extends FakeHTMLMediaElement {
  constructor() { super('AUDIO', false); }
}
globalThis.HTMLMediaElement = FakeHTMLMediaElement;

class FakeDocument extends Emitter {
  constructor() {
    super();
    this.children = [];
    this._mainVideo = null;
  }
  createElement(tag) {
    if (tag === 'audio') { return new FakeAudio(); }
    if (tag === 'video') { return new FakeVideo(); }
    return {};
  }
  querySelector(sel) {
    if (String(sel).includes('video')) { return this._mainVideo; }
    return null;
  }
  get body() {
    const self = this;
    return {
      appendChild(el) {
        el.parentNode = { removeChild(child) { self.children = self.children.filter((c) => c !== child); child.parentNode = null; } };
        self.children.push(el);
      }
    };
  }
  get documentElement() { return this.body; }
}

// --- Globals before loading the script ---------------------------------------
globalThis.window = globalThis;
globalThis.top = globalThis;
globalThis.location = { hostname: 'm.youtube.com', pathname: '/watch', href: 'https://m.youtube.com/watch?v=test' };
globalThis.window.webkit = {
  messageHandlers: { onlyu: { postMessage: (message) => messages.push(message) } }
};
globalThis.URL = {
  createObjectURL(obj) {
    const url = 'blob:onlyu/' + (++blobSeq);
    blobMap.set(url, obj);
    return url;
  },
  revokeObjectURL() {}
};
// Match the iPhone: only ManagedMediaSource is exposed; the global MediaSource and
// SourceBuffer constructors are missing (YouTube uses ManagedSourceBuffer instances).
globalThis.MediaSource = undefined;
globalThis.ManagedMediaSource = ManagedMediaSource;
delete globalThis.SourceBuffer;

try {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { audioSession: { type: 'auto', state: 'inactive' } }
  });
} catch (e) { /* Node may expose a non-replaceable navigator; script handles it */ }
globalThis.document = new FakeDocument();
const mainVideo = new FakeVideo();
document._mainVideo = mainVideo;

vm.runInThisContext(code, { filename: 'audio-handoff.js' });

// --- Install ------------------------------------------------------------------
assert.ok(messages.some((m) => m.type === 'scriptInstalled' && m.script === 'audio-handoff' && m.version === '0.1.2-spike'), 'scriptInstalled posted');
assert.ok(hasLog('pause attribution hook installed'), 'pause attribution hook installed');
const api = window.__onlyuHandoff;
assert.ok(api && api.spike === true, '__onlyuHandoff exposed');
assert.equal(typeof api.onLeaveForeground, 'function', 'leave hook exposed');
assert.equal(typeof api.onEnterForeground, 'function', 'enter hook exposed');
assert.equal(api.active(), false, 'not active before attach');
assert.ok(hasLog('MSE hooks installed'), 'hook installation logged');

// --- 1. Attach on the main video's MediaSource, mirror only the audio SB -----
const realMS = new ManagedMediaSource();
const realURL = URL.createObjectURL(realMS);
mainVideo.src = realURL; // loadstart -> script marks MediaSource active; sourceopen scheduled
await sleep(10);
assert.equal(realMS.readyState, 'open', 'real MediaSource opened');
const videoSB = realMS.addSourceBuffer('video/webm; codecs="vp9"');
assert.ok(!hasLog('audio SourceBuffer added'), 'video SourceBuffer is ignored');
const audioSB = realMS.addSourceBuffer('audio/webm; codecs="opus"');
assert.ok(hasLog('audio SourceBuffer added'), 'audio SourceBuffer logged');
assert.ok(hasLog('hooks append=true remove=true abort=true'), 'instance hooks installed without global SourceBuffer');
assert.ok(hasLog('shadow created'), 'shadow audio created');
const shadowAudio = document.children.find((el) => el.id === 'onlyu-audio-spike');
assert.ok(shadowAudio, 'hidden <audio> shadow appended');

// --- 2. Mirror init + media appends (queued until shadow sourceopen) ----------
const initBytes = new Uint8Array([1, 2, 3, 4]).buffer;
const mediaBytes = new Uint8Array([5, 6, 7, 8, 9]).buffer;
audioSB.appendBuffer(initBytes);
await sleep(20); // real SourceBuffer is updating until updateend
audioSB.appendBuffer(mediaBytes);
videoSB.appendBuffer(new Uint8Array([99, 99]).buffer); // must not be mirrored
await sleep(40);
const shadowMS = shadowAudio._src ? blobMap.get(shadowAudio._src) : null;
assert.ok(shadowMS && shadowMS._sbs.length === 1, 'shadow MediaSource has one SourceBuffer');
const shadowSB = shadowMS._sbs[0];
assert.equal(shadowSB.type, 'audio/webm; codecs="opus"', 'shadow SB has the audio mime type');
assert.equal(shadowSB.appended.length, 2, 'init + media segments mirrored in order');
assert.deepEqual([...new Uint8Array(shadowSB.appended[0])], [1, 2, 3, 4], 'init bytes match');
assert.deepEqual([...new Uint8Array(shadowSB.appended[1])], [5, 6, 7, 8, 9], 'media bytes match');

// --- 3. timestampOffset / remove mirroring -------------------------------------
audioSB.timestampOffset = 12.5;
audioSB.appendBuffer(new Uint8Array([10, 11]).buffer);
await sleep(20);
audioSB.remove(0, 5);
await sleep(30);
assert.equal(shadowSB.appended.length, 3, 'third append mirrored');
assert.equal(shadowSB.timestampOffset, 12.5, 'timestampOffset mirrored with the append');
assert.deepEqual(shadowSB.removed, [[0, 5]], 'remove mirrored');

// --- 4. Shadow starts in sync and swaps audible output -------------------------
mainVideo.currentTime = 10;
mainVideo.paused = false;
mainVideo.dispatch('play');
mainVideo.dispatch('playing');
await sleep(30);
assert.equal(shadowAudio.playCalls >= 1, true, 'shadow play issued');
assert.equal(shadowAudio.paused, false, 'shadow is playing');
assert.equal(api.active(), true, 'handoff active after swap');
assert.equal(mainVideo.muted, true, 'video muted after swap');
assert.equal(shadowAudio.muted, false, 'shadow unmuted after swap');
assert.ok(hasLog('SWAPPED'), 'swap logged');

// --- 5. Drift correction in the foreground ------------------------------------
shadowAudio.currentTime = mainVideo.currentTime + 1.0;
await sleep(650); // one monitor tick
assert.ok(Math.abs(shadowAudio.currentTime - mainVideo.currentTime) <= 0.1, 'drift corrected on tick');
assert.ok(hasLog('resynced shadow') || hasLog('drift'), 'drift correction logged');

// --- 6. A system pause (no interaction) does not pause the shadow -------------
mainVideo.paused = true;
mainVideo.dispatch('pause');
assert.equal(shadowAudio.paused, false, 'system video pause without interaction keeps shadow playing');
assert.ok(hasLog('video paused without recent interaction'), 'system pause classified');
mainVideo.paused = false;
mainVideo.dispatch('play');

// --- 7. A user pause (after touch) pauses the shadow; play resumes it ---------
for (const fn of document._listeners.touchstart || []) { fn({ type: 'touchstart', target: mainVideo }); }
mainVideo.paused = true;
mainVideo.dispatch('pause');
assert.equal(shadowAudio.paused, true, 'user pause pauses shadow');
assert.ok(hasLog('video user-paused'), 'user pause logged');
mainVideo.paused = false;
mainVideo.dispatch('play');
await sleep(30);
assert.equal(shadowAudio.paused, false, 'video play restarts shadow');

// --- 8. Background leave: video pauses, shadow keeps running -------------------
mainVideo.currentTime = 20;
shadowAudio.currentTime = 20;
api.onLeaveForeground(true);
assert.ok(hasLog('hook LEAVE'), 'leave hook logged');
mainVideo.paused = true;
mainVideo.dispatch('pause'); // WebKit pauses the muted video in the background
await sleep(20);
assert.equal(shadowAudio.paused, false, 'shadow keeps playing in background');
const pauseCallsBeforeBackgroundTick = shadowAudio.pauseCalls;
shadowAudio.currentTime = 24;
await sleep(600); // background ticks must not pause or resync the shadow
assert.equal(shadowAudio.paused, false, 'shadow still playing after background tick');
assert.equal(shadowAudio.pauseCalls, pauseCallsBeforeBackgroundTick, 'background tick never pauses shadow');
assert.equal(shadowAudio.currentTime, 24, 'background tick does not seek shadow back to video');
assert.ok(hasLog('tick bg=1'), 'background tick logged');

// --- 9. Foreground return: video resynced to shadow and resumed ---------------
mainVideo.currentTime = 20; // video was paused at 20 while shadow ran to 24
api.onEnterForeground(true);
await sleep(20);
assert.ok(Math.abs(mainVideo.currentTime - 24) <= 0.1, 'video seeked to shadow clock');
assert.equal(mainVideo.paused, false, 'video resumed on foreground');
assert.ok(hasLog('hook ENTER'), 'enter hook logged');

// --- 10. Fail-safe: shadow error restores video audio and stops mirroring -----
const pausedBeforeFail = shadowAudio.pauseCalls;
shadowAudio.dispatch('error');
assert.ok(hasLog('FAIL:'), 'failure logged');
assert.equal(api.active(), false, 'inactive after failure');
assert.equal(mainVideo.muted, false, 'video audio restored (unmuted)');
assert.ok(shadowAudio.pauseCalls > pausedBeforeFail, 'shadow paused on failure');
assert.equal(document.children.includes(shadowAudio), false, 'shadow removed from DOM');
const appendsBefore = shadowSB.appended.length;
audioSB.appendBuffer(new Uint8Array([12, 13]).buffer);
await sleep(20);
assert.equal(shadowSB.appended.length, appendsBefore, 'no mirroring after failure');
assert.ok(hasLog('shadow torn down') === false, 'no misleading teardown log on fail');

console.log('audio-handoff spike harness: all assertions passed');
