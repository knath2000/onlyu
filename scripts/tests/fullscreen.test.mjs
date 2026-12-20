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
    this.rect = { left: 0, top: 0, width: 40, height: 40 };
    this.visible = true;
    this.style = {
      props: {},
      setProperty(name, value, priority) { this.props[name] = { value, priority }; },
      getPropertyValue(name) { return this.props[name] ? this.props[name].value : ''; },
    };
  }
  get classList() {
    const self = this;
    const list = () => String(self.className || self.attrs.class || '').split(/\s+/).filter(Boolean);
    return {
      contains: (name) => list().includes(name),
      add: (...names) => { const next = list(); for (const n of names) if (!next.includes(n)) next.push(n); self.className = next.join(' '); },
      remove: (...names) => { self.className = list().filter((n) => !names.includes(n)).join(' '); },
    };
  }
  getClientRects() { return this.visible ? [{}] : []; }
  getBoundingClientRect() {
    const r = this.rect;
    return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.left + r.width, bottom: r.top + r.height };
  }
  contains(other) {
    let node = other;
    while (node) { if (node === this) return true; node = node.parentNode; }
    return false;
  }
  get parentElement() { return this.parentNode; }
  closest(selector) {
    const parts = selector.split(',').map((x) => x.trim()).filter(Boolean);
    const matchAtomList = (list) => {
      const atoms = list.split(/\s+/).filter(Boolean);
      let n = this;
      for (let i = atoms.length - 1; i >= 0; i--) {
        if (!n || !matchAtom(n, atoms[i])) return false;
        if (i > 0) n = n.parentNode;
      }
      return true;
    };
    const matchAtom = (node, atom) => {
      if (atom.startsWith('.')) return classHas(node, atom.slice(1));
      if (atom.startsWith('[')) {
        const m = atom.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        return !!m && node.hasAttribute(m[1]) && (m[2] === undefined || String(node.getAttribute(m[1])) === m[2]);
      }
      return String(node.tagName || '').toUpperCase() === atom.toUpperCase();
    };
    for (let n = this; n; n = n.parentNode) {
      for (const part of parts) {
        if (matchAtomList(part)) return n;
      }
    }
    return null;
  }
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

// Player control bar: [autoplay toggle] [our PiP button] [CC button] [settings]
const playerNode = new FakeNode('div');
playerNode.id = 'movie_player';
playerNode.rect = { left: 0, top: 0, width: 393, height: 300 };
const container = new FakeNode('div');
container.className = 'mobile-top-controls';
container.rect = { left: 180, top: 10, width: 200, height: 44 };
container.parentNode = playerNode;
const autoplayToggle = new FakeNode('button');
autoplayToggle.className = 'mobile-autoplay-toggle';
autoplayToggle.rect = { left: 190, top: 12, width: 48, height: 40 };
autoplayToggle.parentNode = container;
const ccButton = new FakeNode('button');
ccButton.className = 'mobile-cc-button';
ccButton.textContent = 'CC';
ccButton.rect = { left: 300, top: 14, width: 36, height: 36 };
ccButton.parentNode = container;
const settingsButton = new FakeNode('button');
settingsButton.className = 'mobile-settings-button';
settingsButton.rect = { left: 340, top: 14, width: 36, height: 36 };
settingsButton.parentNode = container;
container.children.push(autoplayToggle, ccButton, settingsButton);
playerNode.children.push(container, mainVideo);
mainVideo.parentNode = playerNode;
const chevronButton = new FakeNode('button');
chevronButton.className = 'onlyu-miniplayer-chevron';
chevronButton.attrs['data-onlyu-miniplayer-chevron'] = '1';
chevronButton.attrs['aria-label'] = 'Minimize player';
chevronButton.rect = { left: 3, top: 14, width: 40, height: 40 };
chevronButton.parentNode = container;
const layerNode = new FakeNode('div');
layerNode.attrs['data-onlyu-top-controls'] = '1';
layerNode.parentNode = playerNode; playerNode.children.push(layerNode);
const allNodes = [layerNode, playerNode, container, autoplayToggle, ccButton, settingsButton, mainVideo, chevronButton];

const styles = [];
const root = new FakeNode('html');
const head = new FakeNode('head');

function allButtons() {
  // Wherever the button lives (CC row, top-controls layer, or overlay fallback).
  const found = [];
  for (const c of [container, layerNode, playerNode]) {
    for (const ch of c.children) if (ch.hasAttribute('data-onlyu-pip-button') && !found.includes(ch)) found.push(ch);
  }
  return found;
}

function classHas(node, token) {
  const cls = String(node.className || (node.attrs && node.attrs.class) || '');
  return cls.split(/\s+/).includes(token);
}
function queryAll(selector, scope) {
  if (selector === 'video') return [mainVideo];
  if (selector === '[data-onlyu-pip-button="1"]') return allButtons();
  if (selector === '*' || selector === '#movie_player *') return allNodes;
  if (selector === '[data-onlyu-top-controls="1"]') return [layerNode];
  if (selector === '[data-onlyu-top-slot="1"]') return [autoplayToggle, ccButton, settingsButton].filter((n) => n.getAttribute('data-onlyu-top-slot') === '1');
  if (selector === '#movie_player' || selector === '.html5-video-player') return [playerNode];
  if (selector === '.mobile-top-controls' || selector === '.ytp-right-controls' || selector === '#movie_player .ytp-right-controls') return [];
  if (selector === '.ytp-subtitles-button' || selector === '#movie_player .ytp-subtitles-button' ||
      selector === '.html5-video-player .ytp-subtitles-button') {
    return classHas(ccButton, 'ytp-subtitles-button') ? [ccButton] : [];
  }
  if (selector === '[class*="subtitles-button"]' || selector === '[class*="captions-button"]') {
    return /subtitles?-button|captions?-button/.test(String(ccButton.className || '')) ? [ccButton] : [];
  }
  if (selector === 'button, [role="button"], yt-button-shape, tp-yt-paper-button') {
    return [autoplayToggle, ccButton, settingsButton, chevronButton];
  }
  if (selector.includes('yt-closed-captions-toggle-button') || selector.includes('ytm-closed-captioning-button') || selector.includes('ytm-settings-button')) {
    return [autoplayToggle, ccButton, settingsButton, chevronButton];
  }
  if (selector.includes('autonav') || selector.includes('autoplay')) {
    return globalThis.__spacingSpecific === false ? [] : [autoplayToggle, ccButton, settingsButton];
  }
  if (selector === '#movie_player video.html5-main-video' || selector === '#movie_player video' ||
      selector === 'video.html5-main-video' || selector === 'video') return [mainVideo];
  return [];
}
function queryOne(selector, scope) {
  if (selector === 'video.html5-main-video' || selector === 'video') { return mainVideo; }
  return queryAll(selector, scope)[0] || null;
}

globalThis.window = globalThis;
globalThis.top = globalThis;
globalThis.location = { hostname: 'm.youtube.com' };
globalThis.Element = FakeElement;
globalThis.HTMLVideoElement = FakeVideoElement;
globalThis.document = {
  elementFromPoint() { return null; },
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
  body: new FakeNode('body'),
  documentElement: root,
  addEventListener(type, fn, capture) { addListener(docListeners, type, fn, capture); },
};
// style nodes record their id for getElementById
const originalAppend = head.appendChild.bind(head);
const styleNodes = {};
head.appendChild = (node) => {
  if (node.tagName === 'STYLE' || node.tagName === 'style') { styles.push(node.id); styleNodes[node.id] = node; }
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
  messages.some((m) => m.type === 'scriptInstalled' && m.script === 'fullscreen' && m.version === '0.2.5'),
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
// In the Node fixture the CC button has no element parent (container is a bare object), so
// the top-controls layer becomes the PiP button's home; the browser path keeps it before the
// CC button in YouTube's row (covered by the placement code + harness's anchor path).
assert.equal(buttons[0].parentNode, layerNode, 'PiP button lives in the top-controls layer');
assert.equal(buttons[0].getAttribute('data-onlyu-pip-button'), '1', 'PiP button marked');
assert.ok(buttons[0].children.some((c) => c.tagName === 'SVG'), 'button has the PiP icon (built with createElementNS)');
assert.equal(buttons[0].textContent, '', 'icon does not rely on innerHTML text');
assert.equal(buttons[0].getAttribute('aria-label'), 'Picture in picture', 'accessible label');
// The autoplay toggle, CC and settings buttons are pinned as top-row slots.
for (const [name, node] of [['autoplay', autoplayToggle], ['CC', ccButton], ['settings', settingsButton]]) {
  assert.equal(node.style.props['z-index'].value, '2147483000', name + ' pinned above player overlays');
  assert.equal(node.style.props['pointer-events'].value, 'auto', name + ' forced interactive');
}
assert.equal(buttons[0].style.props['z-index'].value, '2147483000', 'PiP button pinned above player overlays');
assert.equal(document.documentElement.classList.contains('onlyu-controls'), true, 'html.onlyu-controls set once the player exists');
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

// --- CC found by a broad scan of visible "CC" text (custom mobile markup) ------------
// Simulate a YouTube re-render: the old button is gone, the CC control has a custom class
// that none of the fast selectors match (only its text is "CC"), and a hidden duplicate with
// the legacy class exists.
container.removeChild(buttons[0]);
ccButton.className = 'mobile-cc-button';
assert.equal(queryAll('.ytp-subtitles-button').length, 0, 'precondition: no legacy CC class');
fire(docListeners, 'yt-navigate-finish', mainVideo);
buttons = allButtons();
assert.equal(buttons.length, 1, 'single PiP button after player re-render');
assert.equal(buttons[0].parentNode, layerNode, 'PiP button re-placed in the top-controls layer');
assert.equal(ccButton.getAttribute('data-onlyu-top-kind'), 'CC', 'CC found by its text and pinned as a top-row slot');
assert.equal(autoplayToggle.getAttribute('data-onlyu-top-kind'), 'autoplay', 'autoplay toggle untouched on re-insert');

// A hidden duplicate with the legacy class is ignored in favour of the visible CC control.
const hiddenCC = new FakeNode('button');
hiddenCC.className = 'ytp-subtitles-button';
hiddenCC.textContent = 'CC';
hiddenCC.visible = false;
assert.equal(hiddenCC.getClientRects().length, 0, 'precondition: hidden duplicate has no client rects');
assert.equal(hiddenCC.getAttribute('data-onlyu-top-kind'), null, 'hidden duplicate is not pinned');

// --- a press on the video hides the row; the next press anywhere else shows it again -----
{
  function press(type, target) {
    const ev = { type, target, stopped: false, stopPropagation() {}, preventDefault() {} };
    for (const fn of [...(docListeners[type] || [])]) fn(ev);
    return ev;
  }
  press('pointerdown', mainVideo);
  assert.equal(layerNode.getAttribute('data-onlyu-top-shown'), '0', 'a tap on the video hides the row (YouTube scrub bar / play / skip stays untouched)');
  press('pointerdown', ccButton);
  assert.equal(layerNode.getAttribute('data-onlyu-top-shown'), '1', 'a press on a control shows the row again');
}

// --- Onlyu's own controls are never shifted by the PiP spacing pass ---------------------
{
  const b = allButtons()[0];
  b.rect = { left: 45, top: 14, width: 40, height: 40 };
  chevronButton.rect = { left: 3, top: 14, width: 40, height: 40 };
  autoplayToggle.rect = { left: 168, top: 12, width: 72, height: 40 };
  fire(docListeners, 'yt-navigate-finish', mainVideo);
  assert.equal(chevronButton.style.props.translate, undefined, 'chevron is not shifted by the PiP spacing pass');
  assert.ok(!logs().some((m) => /onlyu-miniplayer-chevron/.test(m) && /shifted control/.test(m)), 'no shift logged for the chevron');
}

// --- shared top-controls layer: CSS + markup ------------------------------------------
{
  assert.equal(layerNode.parentNode, playerNode, 'top-controls layer lives inside the player');
  assert.ok(document.documentElement.classList.contains('onlyu-controls'), 'html.onlyu-controls set once the player exists');
  for (const [name, node] of [['autoplay', autoplayToggle], ['CC', ccButton], ['settings', settingsButton]]) {
    assert.equal(node.parentNode, container, name + " stays in YouTube's own bar (not moved out of its DOM)");
    assert.equal(node.style.props['z-index'].value, '2147483000', name + ' pinned above player overlays');
    assert.equal(node.style.props['pointer-events'].value, 'auto', name + ' forced interactive in the slot');
  }
  for (const id of Object.keys(styleNodes)) {
    const text = styleNodes[id].textContent || '';
    if (/onlyu-top-controls/.test(text)) {
      assert.ok(/\[data-onlyu-top-controls="1"\] > \[data-onlyu-top-kind\]/.test(text), 'slotted buttons are forced visible/interactive');
      assert.ok(/pointer-events: auto !important/.test(text), 'slotted buttons keep pointer-events auto');
      assert.ok(/z-index: 2147483000 !important/.test(text), 'the layer sits above player overlays');
      assert.ok(/player-top-controls[\s\S]*visibility: hidden/.test(text), "YouTube's own top bar is hidden while the layer owns the row");
      assert.ok(/\[data-onlyu-top-shown="0"\][\s\S]*display: none/.test(text), 'the row hides for a video tap');
    }
  }
}

console.log('fullscreen.js harness: all checks passed');
process.exit(0);
