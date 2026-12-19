// Node harness for Onlyu/Scripts/fullscreen.js (docs/USERSCRIPTS.md §3).
// Run: node scripts/tests/fullscreen.test.mjs Onlyu/Scripts/fullscreen.js
// Focus: fullscreen API restoration, the in-player PiP button left of CC, and the PiP guard
// that stops YouTube's player from immediately pulling PiP back inline.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
const messages = [];

// --- minimal DOM ----------------------------------------------------------------
const winListeners = {};
const docListeners = {};

function addListener(map, type, fn, capture) {
  if (capture === false) return; // fullscreen.js only registers capture listeners
  (map[type] ||= []).push(fn);
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.parentNode = null;
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.textContent = '';
    this.id = '';
  }
  get parentElement() { return this.parentNode; }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.children.indexOf(this);
    return this.parentNode.children[i + 1] || null;
  }
  get nextSibling() { return this.nextElementSibling; }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const i = this.children.indexOf(ref);
    child.parentNode = this;
    this.children.splice(i < 0 ? this.children.length : i, 0, child);
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }
  hasAttribute(name) { return name in this.attrs; }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener(type, fn, capture) { addListener(this.listeners, type, fn, capture); }
  querySelector(selector) { return queryOne(selector, this); }
  querySelectorAll(selector) { return queryAll(selector, this); }
}

class FakeElement extends FakeNode {}
class FakeVideoElement extends FakeElement {}

const ElementProto = FakeElement.prototype;
Object.setPrototypeOf(FakeVideoElement.prototype, ElementProto);
class FakeVideo extends FakeVideoElement {
  constructor() {
    super('VIDEO');
    this._mode = 'inline';
    this.paused = false;
    this.disablePictureInPicture = true;
    this.attrs.disablePictureInPicture = '';
    this.attrs.controlsList = 'nodownload nopictureinpicture';
    this.pipCalls = [];
    this.nativeSetPMCalls = [];
    this.fullscreenCalls = 0;
    this.exitFullscreenCalls = 0;
  }
  get webkitPresentationMode() { return this._mode; }
  webkitEnterFullscreen() { this.fullscreenCalls += 1; }
  webkitExitFullscreen() { this.exitFullscreenCalls += 1; }
}
FakeVideoElement.prototype.webkitSetPresentationMode = function (mode) {
  this.nativeSetPMCalls.push(mode);
  this._mode = mode;
  return undefined;
};

const mainVideo = new FakeVideo();

// Player control bar: ... [our PiP button] [CC button] [settings] [fullscreen]
const container = new FakeNode('div');
container.className = 'ytp-right-controls';
mainVideo.parentNode = new FakeNode('div'); // standalone; query map handles nesting
const ccButton = new FakeNode('button');
ccButton.className = 'ytp-button ytp-subtitles-button';
ccButton.textContent = 'CC';
ccButton.parentNode = container;
const settingsButton = new FakeNode('button');
settingsButton.className = 'ytp-button ytp-settings-button';
settingsButton.parentNode = container;
container.children.push(ccButton, settingsButton);

const styles = [];
const root = new FakeNode('html');
const head = new FakeNode('head');

function allButtons() {
  return container.children.filter((c) => c.hasAttribute('data-onlyu-pip-button'));
}

function queryAll(selector, scope) {
  if (selector === 'video') return [mainVideo];
  if (selector === '[data-onlyu-pip-button="1"]') return allButtons();
  if (selector === '.ytp-subtitles-button' || selector === '#movie_player .ytp-subtitles-button') return [ccButton];
  if (selector === '#movie_player' || selector === '.html5-video-player') return [{ tagName: 'DIV', id: 'movie_player', appendChild() {} }];
  if (selector === '.ytp-right-controls' || selector === '#movie_player .ytp-right-controls') return [container];
  if (selector === '#movie_player video.html5-main-video' || selector === '#movie_player video' ||
      selector === 'video.html5-main-video' || selector === 'video') return [mainVideo];
  return [];
}
function queryOne(selector, scope) {
  if (selector === 'video.html5-main-video' || selector === 'video') {
    return scope === mainVideo.parentNode ? mainVideo : null;
  }
  return queryAll(selector, scope)[0] || null;
}

globalThis.window = globalThis;
globalThis.top = globalThis;
globalThis.location = { hostname: 'm.youtube.com' };
globalThis.Element = FakeElement;
globalThis.HTMLVideoElement = FakeVideoElement;
globalThis.document = {
  readyState: 'complete',
  documentElement: root,
  head,
  body: new FakeNode('body'),
  createElement(tag) {
    if (String(tag).toLowerCase() === 'style') return new FakeNode('style');
    return new FakeNode(tag);
  },
  createElementNS(ns, tag) { return new FakeNode(tag); },
  getElementById(id) { return styles.find((s) => s === id) || null; },
  querySelector(selector) { return queryAll(selector)[0] || null; },
  querySelectorAll(selector) { return queryAll(selector); },
  addEventListener(type, fn, capture) { addListener(docListeners, type, fn, capture); },
};
// style nodes record their id for getElementById
const originalAppend = head.appendChild.bind(head);
head.appendChild = (node) => {
  if (node.tagName === 'STYLE' || node.tagName === 'style') { styles.push(node.id); }
  return originalAppend(node);
};
globalThis.window.addEventListener = (type, fn, capture) => addListener(winListeners, type, fn, capture);
globalThis.MutationObserver = class { observe() {} };
globalThis.window.webkit = {
  messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } },
};

function fire(map, type, target, extra = {}) {
  const event = {
    type,
    target,
    stopped: false,
    stopImmediatePropagation() { this.stopped = true; },
    stopPropagation() {},
    preventDefault() {},
    ...extra,
  };
  for (const fn of [...(map[type] || [])]) {
    if (event.stopped) break;
    fn(event);
  }
  return event;
}

vm.runInThisContext(code, { filename: 'fullscreen.js' });

const logs = () => messages.filter((m) => m.type === 'log').map((m) => m.message);

// --- install -------------------------------------------------------------------
assert.ok(
  messages.some((m) => m.type === 'scriptInstalled' && m.script === 'fullscreen' && m.version === '0.2.1'),
  'scriptInstalled posted'
);

// --- disablePictureInPicture stripped before any fullscreen/PiP call -------------
assert.equal(mainVideo.disablePictureInPicture, false, 'disablePictureInPicture property cleared');
assert.equal(mainVideo.hasAttribute('disablePictureInPicture'), false, 'disablePictureInPicture attribute removed');
assert.equal(mainVideo.getAttribute('controlsList'), 'nodownload', 'nopictureinpicture removed from controlsList');

// --- Fullscreen API restored -----------------------------------------------------
assert.equal(document.fullscreenEnabled, true, 'fullscreenEnabled spoofed');
assert.equal(document.webkitFullscreenEnabled, true, 'webkitFullscreenEnabled spoofed');
assert.equal(typeof Element.prototype.requestFullscreen, 'function', 'requestFullscreen patched');
const playerDiv = new FakeElement('div');
const requestResult = playerDiv.requestFullscreen();
assert.ok(requestResult && typeof requestResult.then === 'function', 'requestFullscreen returns a promise');
await requestResult;
assert.equal(mainVideo.fullscreenCalls, 1, 'requestFullscreen on a container enters native fullscreen on the main video');
assert.equal(document.fullscreenElement, mainVideo, 'fullscreenElement reflects the fullscreen video');

// leave native fullscreen normally (no PiP): event must propagate to YouTube
mainVideo._mode = 'inline';
let endFullscreenEvent = fire(winListeners, 'webkitendfullscreen', mainVideo);
assert.equal(endFullscreenEvent.stopped, false, 'normal fullscreen exit event propagates');
assert.equal(document.fullscreenElement, null, 'fullscreenElement cleared after exit');

// --- PiP button inserted immediately before the CC button -----------------------
let buttons = allButtons();
assert.equal(buttons.length, 1, 'exactly one PiP button inserted');
assert.equal(container.children[0], buttons[0], 'PiP button is the first control');
assert.equal(container.children[1], ccButton, 'PiP button sits immediately before the CC button');
assert.ok(buttons[0].children.some((c) => c.tagName === 'SVG'), 'button has the PiP icon (built with createElementNS)');
assert.equal(buttons[0].textContent, '', 'icon does not rely on innerHTML text');
assert.equal(buttons[0].getAttribute('aria-label'), 'Picture in picture', 'accessible label');
assert.ok(logs().some((m) => /PiP button added before CC button/.test(m)), 'insertion logged');

// --- Tapping the PiP button enters PiP and arms the guard -----------------------
const clickEvent = { preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} };
const clickListener = buttons[0].listeners.click[0];
const originalSetPM = FakeVideoElement.prototype.webkitSetPresentationMode;
clickListener(clickEvent);
assert.ok(mainVideo.nativeSetPMCalls.includes('picture-in-picture'), 'button calls webkitSetPresentationMode("picture-in-picture")');
assert.equal(window.__onlyuFs.isPiPWanted(), true, 'PiP guard armed as soon as entry is requested');
assert.equal(buttons[0].getAttribute('data-onlyu-pip-active'), '1', 'button shows active state');

// Presentation mode change to PiP (fires asynchronously in WebKit) must be swallowed so
// YouTube's own listener never sees it and never exits PiP.
mainVideo._mode = 'picture-in-picture';
const entryEvent = fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
assert.equal(entryEvent.stopped, true, 'PiP-entry presentationmodechanged swallowed');
assert.ok(logs().some((m) => /PiP started \(presentationmodechanged -> picture-in-picture\)/.test(m)), 'PiP start logged');

// --- YouTube's immediate exit attempt is refused --------------------------------
mainVideo.webkitSetPresentationMode('inline');
assert.equal(mainVideo.nativeSetPMCalls.includes('inline'), false, 'programmatic inline switch refused while PiP active');
assert.equal(mainVideo._mode, 'picture-in-picture', 'video stays in PiP');
assert.ok(logs().some((m) => /suppressed webkitSetPresentationMode\("inline"\)/.test(m)), 'suppressed exit logged');
// Even if YouTube received the entry event some other way, a direct exit is still blocked.
const exitEvent = fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
assert.equal(exitEvent.stopped, true, 'repeated PiP presentationmodechanged swallowed');

// --- User closes the PiP window: mode becomes inline; event propagates -----------
mainVideo._mode = 'inline';
const backInlineEvent = fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
assert.equal(backInlineEvent.stopped, false, 'return-to-inline event propagates so YouTube restores the page');
assert.equal(window.__onlyuFs.isPiPWanted(), false, 'guard cleared after PiP ends');
assert.ok(logs().some((m) => /PiP ended \(presentationmodechanged -> inline\)/.test(m)), 'PiP end logged');
assert.equal(buttons[0].getAttribute('data-onlyu-pip-active'), null, 'button active state cleared');
// After PiP ends, YouTube's inline switch is allowed again.
mainVideo.webkitSetPresentationMode('inline');
assert.ok(mainVideo.nativeSetPMCalls.includes('inline'), 'inline switch allowed after PiP ended');

// --- Fullscreen -> system PiP button path ---------------------------------------
mainVideo._mode = 'fullscreen';
const beginEvent = fire(winListeners, 'webkitbeginfullscreen', mainVideo);
assert.equal(beginEvent.stopped, false, 'begin-fullscreen event propagates');
assert.equal(document.fullscreenElement, mainVideo, 'fullscreenElement set on native fullscreen');
// User taps the system fullscreen player's PiP button: WebKit ends fullscreen and enters PiP.
mainVideo._mode = 'picture-in-picture';
const endWhilePiP = fire(winListeners, 'webkitendfullscreen', mainVideo);
assert.equal(endWhilePiP.stopped, true, 'end-fullscreen swallowed while switching to PiP');
const sysPipEntry = fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
assert.equal(sysPipEntry.stopped, true, 'system PiP entry event swallowed');
assert.ok(logs().some((m) => /PiP started \(presentationmodechanged -> picture-in-picture\)/.test(m)), 'system PiP start logged');
mainVideo.webkitSetPresentationMode('inline');
assert.equal(mainVideo.nativeSetPMCalls.filter((m) => m === 'inline').length, 1, 'system-PiP guard also refuses YouTube inline exit');
// Clean up PiP.
window.__onlyuFs.exitPiP();
assert.equal(mainVideo._mode, 'inline', 'helper exitPiP switches back inline');

// --- enterPiP helper from page context ------------------------------------------
assert.equal(window.__onlyuFs.enterPiP(), true, 'enterPiP helper works');
assert.equal(mainVideo.nativeSetPMCalls[mainVideo.nativeSetPMCalls.length - 1], 'picture-in-picture', 'helper requested PiP');
mainVideo._mode = 'picture-in-picture';
fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
fire(winListeners, 'leavepictureinpicture', mainVideo);
assert.equal(window.__onlyuFs.isPiPWanted(), false, 'leavepictureinpicture clears the guard and propagates');

// --- CC found by visible "CC" text even without the ytp-subtitles-button class --------
ccButton.className = 'mobile-cc-button';
ccButton.attrs = {};
assert.equal(ccButton.getAttribute('class'), null, 'precondition: no class attrs');
fire(docListeners, 'yt-navigate-finish', mainVideo);
buttons = allButtons();
assert.equal(buttons.length, 1, 'single PiP button after CC class removal');
assert.equal(container.children[0], buttons[0], 'button still immediately before the text-CC button');
assert.ok(logs().some((m) => /PiP button added before CC button \(/.test(m)), 'insertion with anchor details logged');

// --- tab-hidden / frequent sweeps keep only one button --------------------------
fire(docListeners, 'yt-navigate-finish', mainVideo);
buttons = allButtons();
assert.equal(buttons.length, 1, 'sweep does not duplicate the PiP button');
assert.equal(container.children[0], buttons[0], 'button still immediately before CC after sweep');

console.log('fullscreen.js harness: all checks passed');
process.exit(0);
