// Node harness for Onlyu/Scripts/background.js (docs/USERSCRIPTS.md §2).
// Run: node scripts/tests/background.test.mjs Onlyu/Scripts/background.js
// Takes ~4.5 s because it exercises the real 2 s / 4 s timing windows.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
const messages = [];
const winListeners = {};
const docListeners = {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const video = {
  tagName: 'VIDEO',
  paused: false,
  ended: false,
  playCalls: 0,
  play() {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  },
};

class FakeDocument {
  constructor() {
    this.readyState = 'complete';
    this.body = {};
    this._hidden = true; // real (native) visibility state
  }
  addEventListener(type, fn) {
    (docListeners[type] ||= []).push(fn);
  }
  querySelector() {
    return video;
  }
  hasFocus() {
    return false;
  }
}
for (const prop of ['hidden', 'webkitHidden']) {
  Object.defineProperty(FakeDocument.prototype, prop, {
    configurable: true,
    get() { return this._hidden; },
  });
}
for (const prop of ['visibilityState', 'webkitVisibilityState']) {
  Object.defineProperty(FakeDocument.prototype, prop, {
    configurable: true,
    get() { return this._hidden ? 'hidden' : 'visible'; },
  });
}

globalThis.window = globalThis;
globalThis.top = globalThis;
globalThis.location = { hostname: 'm.youtube.com' };
globalThis.Document = FakeDocument;
globalThis.document = new FakeDocument();
globalThis.addEventListener = (type, fn) => {
  (winListeners[type] ||= []).push(fn);
};
globalThis.window.webkit = {
  messageHandlers: { onlyu: { postMessage: (message) => messages.push(message) } },
};

vm.runInThisContext(code, { filename: 'background.js' });

// --- install -----------------------------------------------------------------
assert.ok(
  messages.some((m) => m.type === 'scriptInstalled' && m.script === 'background' && m.version === '0.2.0'),
  'scriptInstalled posted'
);
const bg = window.__onlyuBg;
assert.ok(bg && typeof bg.resume === 'function', '__onlyuBg API exposed');

// --- 1. visibility spoof -------------------------------------------------------
assert.equal(document.hidden, false, 'hidden spoofed');
assert.equal(document.webkitHidden, false, 'webkitHidden spoofed');
assert.equal(document.visibilityState, 'visible', 'visibilityState spoofed');
assert.equal(document.webkitVisibilityState, 'visible', 'webkitVisibilityState spoofed');
assert.equal(document.hasFocus(), true, 'hasFocus spoofed');

function fireSwallowed(type) {
  const event = { type, stopped: false, stopImmediatePropagation() { this.stopped = true; } };
  for (const fn of winListeners[type] || []) fn(event);
  return event;
}
function firePause() {
  for (const fn of docListeners.pause || []) fn({ target: video });
}

// --- 2. hiding while playing records wasPlaying; events are swallowed ----------
video.paused = false;
for (const type of ['visibilitychange', 'webkitvisibilitychange', 'pagehide', 'freeze', 'blur']) {
  assert.ok((winListeners[type] || []).length >= 1, 'capture listener registered for ' + type);
}
let hiddenAt = Date.now();
let event = fireSwallowed('visibilitychange');
assert.equal(event.stopped, true, 'visibilitychange swallowed');

// --- 3. resume() while still playing returns false -----------------------------
assert.equal(bg.resume(), false, 'resume is a no-op while playing');
assert.equal(bg.isPlaying(), true, 'isPlaying true');

// --- 4. pause safety net within 2 s of hiding resumes ---------------------------
video.paused = true; // e.g. WebKit or the page pausing as the app backgrounds
const callsBefore = video.playCalls;
firePause();
assert.equal(video.paused, false, 'pause within 2 s resumed');
assert.equal(video.playCalls, callsBefore + 1);
await sleep(300); // let the 250 ms second attempt fire; it must not double-play
assert.equal(video.playCalls, callsBefore + 1, 'second attempt is a no-op once playing');

// --- 5. pause after 2 s of hiding is respected by the safety net ----------------
await sleep(Math.max(0, 2150 - (Date.now() - hiddenAt)));
video.paused = true;
const callsBeforeLatePause = video.playCalls;
firePause();
assert.equal(video.paused, true, 'pause later than 2 s is not overridden');
assert.equal(video.playCalls, callsBeforeLatePause);

// --- 6. native resume() still works within 4 s of hiding ------------------------
hiddenAt = Date.now();
assert.equal(bg.resume(), true, 'resume() within 4 s plays the paused video');
assert.equal(video.paused, false);
assert.equal(video.playCalls, callsBeforeLatePause + 1);

// --- 7. native resume() expires after 4 s ---------------------------------------
await sleep(4100);
video.paused = true;
const callsBeforeExpired = video.playCalls;
assert.equal(bg.resume(), false, 'resume() expired after 4 s');
assert.equal(video.paused, true);
assert.equal(video.playCalls, callsBeforeExpired);

// --- 8. interruption resume plays regardless of the hide window ------------------
assert.equal(bg.resumeAfterInterruption(), true, 'resumeAfterInterruption plays');
assert.equal(video.paused, false);
assert.equal(bg.resumeAfterInterruption(), false, 'no-op when already playing');

// --- 9. a user pause before hiding is respected ---------------------------------
video.paused = true;
fireSwallowed('blur'); // snapshots wasPlaying = false
assert.equal(bg.resume(), false, 'paused-before-hide is never resumed');
assert.equal(video.paused, true);

// --- 10. passive in sub-frames ---------------------------------------------------
video.paused = false;
fireSwallowed('visibilitychange'); // playing again so wasPlaying = true
delete window.__onlyuBg;
globalThis.top = {}; // simulate an iframe: window.top !== window
vm.runInThisContext(code, { filename: 'background.js' });
assert.ok(window.__onlyuBg, 'sub-frame still gets the marker');
assert.equal(typeof window.__onlyuBg.resume, 'undefined', 'sub-frame stays passive');
globalThis.top = globalThis;

console.log('background.js harness: all checks passed');
