// Node harness for Onlyu/Scripts/background.js (docs/USERSCRIPTS.md §2).
// Run: node scripts/tests/background.test.mjs Onlyu/Scripts/background.js
// Takes ~9 s because it exercises the real 2 s / 6 s timing windows.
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
  messages.some((m) => m.type === 'scriptInstalled' && m.script === 'background' && m.version === '0.3.0'),
  'scriptInstalled posted'
);
const bg = window.__onlyuBg;
assert.ok(bg && typeof bg.resume === 'function', '__onlyuBg API exposed');
assert.equal(typeof bg.leaveForeground, 'function', 'leaveForeground exposed');
assert.equal(typeof bg.enterForeground, 'function', 'enterForeground exposed');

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

// --- 2. willResignActive snapshot + swallowed lifecycle events ------------------
video.paused = false;
for (const type of ['visibilitychange', 'webkitvisibilitychange', 'pagehide', 'freeze', 'blur']) {
  assert.ok((winListeners[type] || []).length >= 1, 'capture listener registered for ' + type);
}
assert.equal(bg.leaveForeground(), true, 'leaveForeground snapshots playing video');
const event = fireSwallowed('visibilitychange');
assert.equal(event.stopped, true, 'visibilitychange swallowed');
assert.equal(bg.resume(), false, 'resume is a no-op while playing');
assert.equal(bg.isPlaying(), true, 'isPlaying true');

// --- 3. system pause WITH a pause event within 2 s is undone by the safety net ---
video.paused = true;
const callsBefore = video.playCalls;
firePause();
assert.equal(video.paused, false, 'pause within 2 s resumed');
assert.equal(video.playCalls, callsBefore + 1);
await sleep(300); // 250 ms second attempt; must not double-play
assert.equal(video.playCalls, callsBefore + 1, 'second attempt is a no-op once playing');

// --- 4. system pause WITHOUT a pause event, then a later swallowed event -----------
// The later pagehide must not overwrite the wasPlaying snapshot from leaveForeground.
video.paused = true;
const callsBeforeResume = video.playCalls;
fireSwallowed('pagehide');
assert.equal(bg.resume(), true, 'resume() still plays after a later swallowed event');
assert.equal(video.paused, false);
assert.equal(video.playCalls, callsBeforeResume + 1);

// --- 5. transition pause that lands BEFORE leaveForeground is tolerated ------------
bg.enterForeground();
video.paused = true;
firePause(); // system pause event arrives while no cycle is active yet; records lastPauseAt
fireSwallowed('blur'); // cycle opens with wasPlaying=false
assert.equal(bg.leaveForeground(), true, 'pause at the transition counts as the system pause');
assert.equal(bg.resume(), true, 'resume undoes it');
assert.equal(video.paused, false);

// --- 6. enterForeground resets the cycle ------------------------------------------
assert.equal(bg.enterForeground(), true);
video.paused = true;
assert.equal(bg.resume(), false, 'no resume after foregrounding');
assert.equal(bg.leaveForeground(), false, 'paused-before-leaving is not a playing snapshot');
assert.equal(bg.resume(), false, 'paused-before-leaving is never resumed');
assert.equal(video.paused, true);

// --- 7. a user pause later than 2 s is respected by the safety net and resume() -----
bg.enterForeground();
video.paused = false;
assert.equal(bg.leaveForeground(), true);
await sleep(2150);
video.paused = true;
const callsBeforeLatePause = video.playCalls;
firePause();
assert.equal(video.paused, true, 'pause later than 2 s is not overridden');
assert.equal(video.playCalls, callsBeforeLatePause);
assert.equal(bg.resume(), false, 'resume() refuses to undo a late (user) pause');
assert.equal(video.paused, true);

// --- 8. interruption resume plays a paused video regardless of the hide window ------
assert.equal(bg.resumeAfterInterruption(), true, 'resumeAfterInterruption plays');
assert.equal(video.paused, false);
assert.equal(bg.resumeAfterInterruption(), false, 'no-op when already playing');

// --- 9. resume() expires after 6 s ---------------------------------------------------
bg.enterForeground();
video.paused = false;
assert.equal(bg.leaveForeground(), true);
await sleep(6150);
video.paused = true;
const callsBeforeExpiry = video.playCalls;
assert.equal(bg.resume(), false, 'resume() expired after 6 s');
assert.equal(video.paused, true);
assert.equal(video.playCalls, callsBeforeExpiry);

// --- 10. passive in sub-frames / non-YouTube hosts -----------------------------------
video.paused = false;
fireSwallowed('visibilitychange');
delete window.__onlyuBg;
globalThis.top = {}; // simulate an iframe: window.top !== window
vm.runInThisContext(code, { filename: 'background.js' });
assert.ok(window.__onlyuBg, 'sub-frame still gets the marker');
assert.equal(typeof window.__onlyuBg.resume, 'undefined', 'sub-frame stays passive');
assert.equal(typeof window.__onlyuBg.leaveForeground, 'undefined', 'sub-frame has no leaveForeground');
globalThis.top = globalThis;

console.log('background.js harness: all checks passed');
