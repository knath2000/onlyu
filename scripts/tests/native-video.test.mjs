// Node harness for Onlyu/Scripts/native-video.js (Phase 0 native video overlay spike).
// Run: node scripts/tests/native-video.test.mjs Onlyu/Scripts/native-video.js
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
const messages = [];
const logs = () => messages.filter((m) => m.type === 'log').map((m) => m.message);
const native = (action) => messages.filter((m) => m.type === 'nativeVideo' && m.action === action);
const hasLog = (text) => logs().some((m) => m.includes(text));

const classes = new Set();
const styleNodes = [];
const documentElement = {
  classList: {
    add: (name) => classes.add(name),
    remove: (name) => classes.delete(name),
    contains: (name) => classes.has(name)
  }
};
const head = { appendChild: (node) => { styleNodes.push(node); return node; } };

class FakeVideo {
  constructor() {
    this.tagName = 'VIDEO';
    this.paused = false;
    this.ended = false;
    this.currentTime = 42.5;
    this.duration = 600;
    this.muted = false;
    this.playCalls = 0;
    this.pauseCalls = 0;
  }
  getBoundingClientRect() {
    return { left: 0, top: 100, width: 390, height: 219.375 };
  }
  pause() {
    this.pauseCalls += 1;
    this.paused = true;
  }
  play() {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  }
}
const video = new FakeVideo();

globalThis.window = globalThis;
globalThis.top = globalThis;
globalThis.innerWidth = 390;
globalThis.innerHeight = 844;
globalThis.devicePixelRatio = 3;
globalThis.location = { hostname: 'm.youtube.com', pathname: '/watch', href: 'https://m.youtube.com/watch?v=VIDEO1' };
globalThis.__onlyuRole = 'watch';
globalThis.window.webkit = {
  messageHandlers: { onlyu: { postMessage: (message) => messages.push(message) } }
};
globalThis.document = {
  documentElement,
  head,
  createElement(tag) {
    assert.equal(tag, 'style');
    return { id: '', textContent: '' };
  },
  getElementById(id) {
    return styleNodes.find((node) => node.id === id) || null;
  },
  querySelector(selector) {
    if (String(selector).includes('video')) { return video; }
    return null;
  }
};
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { userAgent: 'TestAgent/1.0' }
});
globalThis.ytcfg = {
  get(key) {
    return {
      INNERTUBE_CONTEXT: { client: { visitorData: 'VISITOR1', hl: 'en', gl: 'US', clientVersion: '2.0' } },
      INNERTUBE_API_KEY: 'KEY123',
      HL: 'en',
      GL: 'US'
    }[key];
  }
};

vm.runInThisContext(code, { filename: 'native-video.js' });

// --- install + API -------------------------------------------------------------
assert.ok(messages.some((m) => m.type === 'scriptInstalled' && m.script === 'native-video' && m.version === '0.1.0-spike'), 'scriptInstalled posted');
const api = window.__onlyuNativeVideo;
assert.ok(api && api.spike === true, '__onlyuNativeVideo exposed');
assert.equal(api.active(), false);
assert.equal(hasLog('installed video=VIDEO1'), true, 'installed log');

// --- 1. context() ---------------------------------------------------------------
const ctx = api.context();
assert.equal(ctx.videoId, 'VIDEO1');
assert.equal(ctx.apiKey, 'KEY123');
assert.equal(ctx.visitorData, 'VISITOR1');
assert.equal(ctx.hl, 'en');
assert.equal(ctx.gl, 'US');
assert.equal(ctx.rect.found, true);
assert.equal(ctx.rect.x, 0);
assert.equal(ctx.rect.y, 100);
assert.equal(ctx.rect.width, 390);
assert.equal(ctx.rect.height, 219.375);

// --- 2. enterOverlay hides pixels, pauses/mutes, posts rect ---------------------
assert.equal(api.enterOverlay(), true);
assert.equal(api.active(), true);
assert.equal(window.__onlyuNativeVideoActive, true, 'native video active flag set for native-audio stand-down');
assert.equal(classes.has('onlyu-native-video'), true, 'CSS class applied');
assert.equal(api.isVideoHidden(), true);
assert.equal(styleNodes.length, 1, 'style element injected');
assert.ok(styleNodes[0].textContent.includes('background: transparent'), 'player containers transparent');
assert.ok(styleNodes[0].textContent.includes('opacity: 0 !important'), 'web video pixels hidden');
assert.equal(video.paused, true, 'web video paused');
assert.equal(video.pauseCalls, 1);
assert.equal(video.muted, true, 'web video muted');
assert.equal(native('rect').length, 1, 'initial rect posted');
const rect = native('rect')[0];
assert.equal(rect.found, true);
assert.equal(rect.videoId, 'VIDEO1');
assert.equal(rect.width, 390);
assert.equal(rect.height, 219.375);
assert.equal(rect.viewportWidth, 390);
assert.equal(rect.viewportHeight, 844);
assert.equal(rect.dpr, 3);
assert.ok(hasLog('overlay enter video=VIDEO1 paused=1 savedT=42.50 savedPaused=0'), 'enter log');

// idempotent enter still reports rect
assert.equal(api.enterOverlay(), true);
assert.equal(native('rect').length, 2, 're-enter reports rect');

// reportRect works while active
api.reportRect();
assert.equal(native('rect').length, 3);

// --- 3. exitOverlay(true) restores web video/time/mute -------------------------
video.currentTime = 3.0;
assert.equal(api.exitOverlay(true), true);
assert.equal(api.active(), false);
assert.equal(window.__onlyuNativeVideoActive, false, 'active flag cleared');
assert.equal(classes.has('onlyu-native-video'), false, 'CSS class removed');
assert.equal(api.isVideoHidden(), false);
assert.equal(video.paused, false, 'web video resumed');
assert.equal(video.playCalls, 1, 'play called');
assert.equal(video.muted, false, 'mute restored');
assert.equal(video.currentTime, 42.5, 'saved time restored');
assert.ok(hasLog('overlay exit restoreWeb=1'), 'exit log');

// --- 4. exitOverlay(false) leaves web paused/muted but unmuted -----------------
video.paused = false;
video.muted = false;
video.currentTime = 42.5;
api.enterOverlay();
video.currentTime = 1.0;
api.exitOverlay(false);
assert.equal(video.paused, true, 'web stays paused on no-restore exit');
assert.equal(video.playCalls, 1, 'no extra play');
assert.equal(video.muted, false, 'unmuted for fallback');

// --- 5. saved paused state is respected ---------------------------------------
video.paused = true;
video.muted = false;
video.currentTime = 10;
api.enterOverlay();
api.exitOverlay(true);
assert.equal(video.playCalls, 1, 'paused web video is not resumed');
assert.equal(video.muted, false);

console.log('native-video tests passed');
