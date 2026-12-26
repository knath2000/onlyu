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
    this.nodeType = 1;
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
    // A child of the portal is laid out at its inline left/top/width/height (set by
    // fullscreen.js) relative to the portal (== the overlay box, origin 0,0).
    if (this.parentNode && this.parentNode.getAttribute && this.parentNode.getAttribute('data-onlyu-top-controls') === '1' &&
        this.style.props.left && this.style.props.top) {
      const l = parseFloat(this.style.props.left.value);
      const t = parseFloat(this.style.props.top.value);
      const w = parseFloat((this.style.props.width || {}).value || '40');
      const h = parseFloat((this.style.props.height || {}).value || '40');
      return { left: l, top: t, width: w, height: h, right: l + w, bottom: t + h };
    }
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
    const matchAtom = (node, atom) => {
      if (atom.startsWith('#')) return node.id === atom.slice(1);
      if (atom.startsWith('.')) return classHas(node, atom.slice(1));
      if (atom.includes('.') && !atom.startsWith('.')) {
        // tag.cls
        const [tag, cls] = atom.split('.');
        return String(node.tagName || '').toUpperCase() === tag.toUpperCase() && classHas(node, cls);
      }
      if (atom.includes('[') && !atom.startsWith('[')) {
        // tag[attr="v"] / tag.cls[attr]
        const cls = atom.match(/\.([A-Za-z0-9_-]+)/);
        const attr = atom.match(/\[([^=\]]+)(?:="([^"]*)")?\]/);
        const tag = atom.split(/[.\[]/)[0];
        if (tag && String(node.tagName || '').toUpperCase() !== tag.toUpperCase()) return false;
        if (cls && !classHas(node, cls[1])) return false;
        if (attr) return node.hasAttribute(attr[1]) && (attr[2] === undefined || String(node.getAttribute(attr[1])) === attr[2]);
        return true;
      }
      if (atom.startsWith('[')) {
        const m = atom.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        return !!m && node.hasAttribute(m[1]) && (m[2] === undefined || String(node.getAttribute(m[1])) === m[2]);
      }
      return String(node.tagName || '').toUpperCase() === atom.toUpperCase();
    };
    const matchAtomList = (list, start) => {
      const atoms = list.split(/\s+/).filter(Boolean);
      let n = start;
      for (let i = atoms.length - 1; i >= 0; i--) {
        if (!n || !matchAtom(n, atoms[i])) return false;
        if (i > 0) n = n.parentNode;
      }
      return true;
    };
    for (let n = this; n; n = n.parentNode) {
      for (const part of parts) {
        if (matchAtomList(part, n)) return n;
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
  querySelector(selector) {
    // Descendant lookup on a node: walk our own subtree for simple attribute selectors the
    // global stub doesn't index (e.g. '[data-onlyu-miniplayer-chevron="1"]' inside the portal).
    const m = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    if (m) {
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (ch.hasAttribute(m[1]) && (m[2] === undefined || String(ch.getAttribute(m[1])) === m[2])) return ch;
          const nested = walk(ch);
          if (nested) return nested;
        }
        return null;
      };
      const local = walk(this);
      if (local) return local;
    }
    return queryAll(selector, this).find((n) => n === this || this.contains(n)) || null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children || []) {
        if (queryAll(selector, ch).includes(ch)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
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
  webkitExitFullscreen() { this.exitFullscreenCalls += 1; }
}
FakeVideoElement.prototype.webkitSetPresentationMode = function (mode) {
  this.nativeSetPMCalls.push(mode);
  this._mode = mode;
  return undefined;
};

// On the prototype, as in WebKit, so the script's patches are the ones called.
FakeVideoElement.prototype.webkitEnterFullscreen = function () { this.fullscreenCalls += 1; };
FakeVideoElement.prototype.webkitEnterFullScreen = function () { this.fullscreenCalls += 1; };

const mainVideo = new FakeVideo();

// Mobile watch page structure (from YouTube's JS, confirmed by build 26 diagnostics):
//   #movie_player
//   #player-container-id
//     #player-control-overlay
//       .player-controls-content           (overlay content — the portal's host)
//         .player-controls-background-container
//           .player-controls-background    (YouTube's full-width player-tap surface)
//         .player-controls-top
//           .player-controls-top-right
//             [autoplay toggle] [CC button] [settings button]
//         ... portal appended here as the LAST child
const playerNode = new FakeNode('div');
playerNode.id = 'movie_player';
// YouTube's own fullscreen state, separate from the video element's (§31).
let ytFullscreen = false;
const fauxCalls = [];
playerNode.isFullscreen = () => ytFullscreen;
playerNode.setFauxFullscreen = (value) => {
  fauxCalls.push({ value, fullscreenElement: document.fullscreenElement });
  ytFullscreen = value;
};
playerNode.rect = { left: 0, top: 0, width: 393, height: 300 };
const container = new FakeNode('div');
container.className = 'player-controls-top';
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

const playerContainerNode = new FakeNode('div');
playerContainerNode.id = 'player-container-id';
playerContainerNode.parentNode = playerNode;
const overlayNode = new FakeNode('div');
overlayNode.id = 'player-control-overlay';
overlayNode.rect = { left: 0, top: 0, width: 393, height: 300 };
overlayNode.parentNode = playerNode;
const controlsContentNode = new FakeNode('div');
controlsContentNode.className = 'player-controls-content';
controlsContentNode.rect = { left: 0, top: 0, width: 393, height: 300 };
controlsContentNode.parentNode = overlayNode;
overlayNode.children.push(controlsContentNode);
const backgroundNode = new FakeNode('div');
backgroundNode.className = 'player-controls-background contrast-audit-fixes';
backgroundNode.rect = { left: 0, top: 0, width: 393, height: 300 };
backgroundNode.parentNode = controlsContentNode;
controlsContentNode.children.push(backgroundNode);
// YouTube's playback chrome (pause / play / skip / scrub) lives in the same overlay content
// layer as the background and the top bar; hiding the content hides both groups together.
const bottomControls = new FakeNode('div');
bottomControls.className = 'player-controls-bottom';
bottomControls.rect = { left: 0, top: 220, width: 393, height: 80 };
bottomControls.parentNode = controlsContentNode;
const playButton = new FakeNode('button');
playButton.className = 'player-play-button';
playButton.textContent = 'Play';
playButton.rect = { left: 170, top: 260, width: 40, height: 40 };
playButton.parentNode = bottomControls;
const skipButton = new FakeNode('button');
skipButton.className = 'player-skip-button';
skipButton.textContent = 'Skip';
skipButton.rect = { left: 250, top: 260, width: 40, height: 40 };
skipButton.parentNode = bottomControls;
bottomControls.children.push(playButton, skipButton);
const autohideMenu = new FakeNode('div');
autohideMenu.className = 'ytp-settings-menu';
autohideMenu.visible = false;
controlsContentNode.children.push(bottomControls);
// The top bar lives inside the overlay content, after the background.
controlsContentNode.children.push(container);
container.parentNode = controlsContentNode;

const chevronButton = new FakeNode('button');
chevronButton.className = 'onlyu-miniplayer-chevron';
chevronButton.attrs['data-onlyu-miniplayer-chevron'] = '1';
chevronButton.attrs['aria-label'] = 'Minimize player';
chevronButton.rect = { left: 3, top: 14, width: 40, height: 40 };
chevronButton.parentNode = controlsContentNode;
controlsContentNode.children.push(chevronButton);

// The portal is created by the script under test; these are the nodes the stub returns.
const allNodes = [playerNode, playerContainerNode, overlayNode, controlsContentNode, backgroundNode, bottomControls, playButton, skipButton, container, autoplayToggle, ccButton, settingsButton, mainVideo, chevronButton];

const styles = [];
const root = new FakeNode('html');
const head = new FakeNode('head');

// True while YouTube has not created its controls overlay yet; the portal then sits in
// #player-container-id (only the late-controls cases set this).
let overlayMissing = false;
const curContent = () => overlayMissing ? playerContainerNode : globalThis.__controlsContent || controlsContentNode;
const portalNode = () => curContent().children.find((c) => c.getAttribute && c.getAttribute('data-onlyu-top-controls') === '1') || null;
function allButtons() {
  // Wherever the button lives (CC row, the top-controls portal, or overlay fallback).
  const found = [];
  const portal = portalNode();
  for (const c of [portal, curContent(), container, playerNode, overlayNode]) {
    if (!c) continue;
    for (const ch of c.children) if (ch.hasAttribute('data-onlyu-pip-button') && !found.includes(ch)) found.push(ch);
  }
  return found;
}

function classHas(node, token) {
  const cls = String(node.className || (node.attrs && node.attrs.class) || '');
  return cls.split(/\s+/).includes(token);
}
function queryAll(selector, scope) {
  if (selector.includes('.ytp-popup') && selector.includes('[role="menu"]')) {
    return autohideMenu.visible ? [autohideMenu] : [];
  }
  if (overlayMissing && (selector === '#player-control-overlay' || selector === '.player-controls-content')) return [];
  if (selector === 'video') return [mainVideo];
  if (selector === '[data-onlyu-pip-button="1"]') return allButtons();
  if (selector === '*' || selector === '#movie_player *') return allNodes;
  if (selector === '[data-onlyu-top-controls="1"]') return portalNode() ? [portalNode()] : [];
  if (selector === '[data-onlyu-top-kind]') return portalNode() ? portalNode().children.filter((n) => n.getAttribute('data-onlyu-top-kind')) : [];
  if (selector === '[data-onlyu-pip-button="1"]') return allButtons();
  if (selector === '[data-onlyu-top-slot="1"]') return [autoplayToggle, ccButton, settingsButton].filter((n) => n.getAttribute('data-onlyu-top-slot') === '1');
  if (selector === '#movie_player' || selector === '.html5-video-player') return [playerNode];
  if (selector === '#player-control-overlay') return [overlayNode];
  if (selector === '.player-controls-content') return [curContent()];
  if (selector === '#player-container-id') return [playerContainerNode];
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
  if (selector.startsWith('button, [role="button"], yt-closed-captions-toggle-button') ||
      selector.includes('yt-closed-captions-toggle-button')) {
    // Scan selectors used on the overlay / player container / player.
    return [...new Set([autoplayToggle, ccButton, settingsButton, chevronButton, ...portalChildren()])];
  }
  if (selector === '#movie_player video.html5-main-video' || selector === '#movie_player video' ||
      selector === 'video.html5-main-video' || selector === 'video') return [mainVideo];
  return [];
}
function portalChildren() { const p = portalNode(); return p ? p.children : []; }
function queryOne(selector, scope) {
  if (selector === 'video.html5-main-video' || selector === 'video') { return mainVideo; }
  return queryAll(selector, scope)[0] || null;
}

globalThis.window = globalThis;
globalThis.top = globalThis;
globalThis.location = { hostname: 'm.youtube.com', pathname: '/watch' };
globalThis.Element = FakeElement;
globalThis.HTMLVideoElement = FakeVideoElement;
globalThis.document = {
  elementFromPoint(x, y) {
    // The portal (last child of .player-controls-content) paints above the background.
    // A portal child is laid out at its inline left/top/width/height (set by fullscreen.js).
    const p = portalNode();
    if (p) {
      // Only children with a real box are hit; children without inline geometry are not laid
      // out over the overlay yet (the script always sets left/top/width/height inline).
      const hits = [];
      for (const ch of p.children) {
        if (!(ch.style.props.left && ch.style.props.top)) continue;
        const l = parseFloat(ch.style.props.left.value);
        const t = parseFloat(ch.style.props.top.value);
        const w = parseFloat((ch.style.props.width || {}).value || '40');
        const h = parseFloat((ch.style.props.height || {}).value || '40');
        if (x >= l && x < l + w && y >= t && y < t + h) hits.push(ch);
      }
      if (hits.length) return hits[hits.length - 1]; // last in DOM = painted on top
    }
    return backgroundNode;
  },
  readyState: 'complete',
  documentElement: root,
  head,
  body: new FakeNode('body'),
  createElement(tag) {
    if (String(tag).toLowerCase() === 'style') return new FakeNode('style');
    return new FakeNode(tag);
  },
  createElementNS(ns, tag) { return new FakeNode(tag); },
  getElementById(id) {
    if (overlayMissing && id === 'player-container-id') return playerContainerNode;
    return styles.find((s) => s === id) || null;
  },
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
const mutationCallbacks = [];
globalThis.MutationObserver = class {
  constructor(callback) { mutationCallbacks.push(callback); }
  observe() {}
};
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
// Uncomment for debugging: dump the log lines.
// Uncomment for debugging:
// process.on('exit', () => console.log('LOGS:\n' + logs().join('\n')));

// --- install -------------------------------------------------------------------
assert.ok(
  messages.some((m) => m.type === 'scriptInstalled' && m.script === 'fullscreen' && m.version === '0.3.9'),
  'scriptInstalled posted'
);

// --- disablePictureInPicture stays true by default (opt-in PiP) ------------------
assert.equal(mainVideo.disablePictureInPicture, true, 'disablePictureInPicture stays enabled by default');
assert.equal(mainVideo.hasAttribute('disablePictureInPicture'), true, 'disablePictureInPicture attribute present by default');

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

// --- The portal: last child of .player-controls-content, above the background --------
// The portal is created by installTopControls() at document start; the PiP button is inserted
// on the sweep. The stub's setTimeout never runs, so fire a real event the script sweeps on
// (yt-page-data-updated → sweep()) — and again if setup deferred the insertion with a timer.
fire(docListeners, 'yt-page-data-updated', mainVideo);   // sweep(): places the PiP button in the portal
fire(docListeners, 'yt-navigate-finish', mainVideo);      // re-scan + position every portal child (logged)
const portal = portalNode();
assert.ok(portal, 'portal created inside the overlay');
assert.equal(portal.parentNode, controlsContentNode, 'portal sits in .player-controls-content (the overlay stack of .player-controls-background)');
assert.equal(controlsContentNode.children[controlsContentNode.children.length - 1], portal, 'portal is the LAST child (paints above the background)');
assert.equal(portal.getAttribute('data-onlyu-top-shown'), '1', 'portal shown by default');
// The portal's geometry (position:absolute; inset:0; pointer-events:none; z-index:2147483647)
// lives in the shared <style> sheet, checked in the portal-CSS block below.
assert.ok(logs().some((m) => /portal inside player-controls-content/.test(m)), 'portal parent logged');
assert.ok(logs().some((m) => /portal scanned top controls:.*autoplay@.*CC@.*settings@/.test(m)), 'scan found autoplay, CC, settings inside the overlay');

// --- PiP button + real YouTube buttons all live in the portal -----------------------
let buttons = allButtons();
assert.equal(buttons.length, 1, 'exactly one PiP button inserted');
assert.equal(buttons[0].parentNode, portal, 'PiP button lives in the portal');
assert.equal(buttons[0].getAttribute('data-onlyu-pip-button'), '1', 'PiP button marked');
assert.equal(buttons[0].getAttribute('data-onlyu-top-kind'), 'PiP', 'PiP tagged as a portal kind');
assert.ok(buttons[0].children.some((c) => c.tagName === 'SVG'), 'button has the PiP icon (built with createElementNS)');
assert.equal(buttons[0].textContent, '', 'icon does not rely on innerHTML text');
assert.equal(buttons[0].getAttribute('aria-label'), 'Picture in picture', 'accessible label');
assert.ok(logs().some((m) => /PiP button added to the top-controls portal/.test(m)), 'portal insertion logged');
// The real YouTube buttons are MOVED (not cloned) into the portal, tagged by kind and
// positioned over the top strip of the video. Earliest-first: chevron left, autoplay, CC,
// settings, PiP right.
assert.equal(autoplayToggle.parentNode, portal, 'autoplay toggle moved into the portal');
assert.equal(ccButton.parentNode, portal, 'CC button moved into the portal');
assert.equal(settingsButton.parentNode, portal, 'settings button moved into the portal');
assert.equal(autoplayToggle.getAttribute('data-onlyu-top-kind'), 'autoplay');
assert.equal(ccButton.getAttribute('data-onlyu-top-kind'), 'CC');
assert.equal(settingsButton.getAttribute('data-onlyu-top-kind'), 'settings');
// The row is right-aligned between the chevron (12..52) and the PiP (341..381):
// autoplay 189..237 (48w), CC 245..285 (40w), settings 293..333 (40w) — uniform y=8, h=40, gap=8.
for (const [name, node, x] of [['autoplay', autoplayToggle, 189], ['CC', ccButton, 245], ['settings', settingsButton, 293], ['PiP', buttons[0], 341]]) {
  assert.equal(node.style.props.position.value, 'absolute', name + ' absolutely positioned in the portal');
  assert.equal(node.style.props.left.value, x + 'px', name + ' placed at its measured x');
  assert.equal(node.style.props.top.value, '8px', name + ' placed over the top strip of the video');
  assert.equal(node.style.props.width.value, (name === 'autoplay' ? '48px' : '40px'), name + ' keeps its normalized width');
  assert.equal(node.style.props.height.value, '40px', name + ' keeps its normalized height');
  assert.equal(node.style.props['pointer-events'].value, 'auto', name + ' is interactive');
  assert.equal(node.style.props['z-index'].value, '2', name + ' paints above the portal baseline');
}
// The chevron (created by miniplayer.js) joins the portal at the top-left.
const portalChevron = chevronButton;
assert.equal(portalChevron.parentNode, portal, 'chevron joins the portal');
assert.equal(portalChevron.style.props.left.value, '12px', 'chevron placed top-left');
assert.equal(portalChevron.style.props.top.value, '8px', 'chevron placed top-left');
assert.equal(document.documentElement.classList.contains('onlyu-controls'), true, 'html.onlyu-controls set once the player exists');

// --- Hit test: a tap at the centre of each control lands ON the control, never on the background
{
  let hit = null;
  for (const node of [portalChevron, autoplayToggle, ccButton, settingsButton, buttons[0]]) {
    // A portal child is laid out at its inline left/top/width/height, not its fixture rect.
    const l = parseFloat(node.style.props.left.value);
    const t = parseFloat(node.style.props.top.value);
    const w = parseFloat(node.style.props.width.value);
    const h = parseFloat(node.style.props.height.value);
    hit = document.elementFromPoint(Math.round(l + w / 2), Math.round(t + h / 2));
    assert.equal(hit, node, 'elementFromPoint at ' + node.getAttribute('data-onlyu-top-kind') + ' returns the control itself');
  }
  // The player background is still reachable outside the controls (the video tap surface).
  assert.equal(document.elementFromPoint(200, 200), backgroundNode, 'the rest of the video is still YouTube\'s background surface');
  const hitLines = logs().filter((m) => /hit test \(/.test(m)).join('\n');
  for (const kind of ['autoplay', 'CC', 'settings', 'chevron', 'PiP']) {
    assert.ok(new RegExp(kind + ' rect=.*hit=self').test(hitLines), kind + ' hit test reports hit=self');
  }
  assert.ok(!/hit=div\.player-controls-background/.test(hitLines), 'no control is hit-tested to the background');
}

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
// Past the grace period after fullscreen, PiP counts as coming from the inline player.
await new Promise((resolve) => setTimeout(resolve, 1100));
// Unsolicited PiP entry from the inline player: do not arm the guard,
// let the event propagate, and immediately exit back to inline.
const sysPipEntry = fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
assert.equal(sysPipEntry.stopped, false, 'unsolicited PiP entry event is not swallowed');
assert.ok(logs().some((m) => /unsolicited picture-in-picture/.test(m)), 'unsolicited PiP exit logged');
assert.equal(mainVideo._mode, 'inline', 'unsolicited PiP immediately exited back to inline');

// --- enterPiP helper from page context ------------------------------------------
assert.equal(window.__onlyuFs.enterPiP(), true, 'enterPiP helper works');
assert.equal(mainVideo.nativeSetPMCalls[mainVideo.nativeSetPMCalls.length - 1], 'picture-in-picture', 'helper requested PiP');
mainVideo._mode = 'picture-in-picture';
fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
fire(winListeners, 'leavepictureinpicture', mainVideo);
assert.equal(window.__onlyuFs.isPiPWanted(), false, 'leavepictureinpicture clears the guard and propagates');

// --- CC found by a broad scan of visible "CC" text (custom mobile markup) ------------
// Simulate a YouTube re-render: remove the PiP button and the CC/settings from the portal,
// reset their classes so only the visible "CC" text identifies CC, and drop a fresh overlay
// content node (new .player-controls-content). A hidden duplicate with the legacy class
// exists and must be ignored.
const oldContent = controlsContentNode;
const newContent = new FakeNode('div');
newContent.className = 'player-controls-content';
newContent.rect = { left: 0, top: 0, width: 393, height: 300 };
newContent.parentNode = overlayNode;
overlayNode.insertBefore(newContent, oldContent);
overlayNode.removeChild(oldContent);
// The fresh content also has its own background tap surface (the old one was detached with
// the old content node).
backgroundNode.parentNode = newContent;
newContent.children.push(backgroundNode);
bottomControls.parentNode = newContent;
newContent.children.push(bottomControls);
allNodes.push(newContent);
const newTopBar = new FakeNode('div');
newTopBar.className = 'player-controls-top';
newTopBar.parentNode = newContent;
newContent.appendChild(newTopBar);
ccButton.className = 'mobile-cc-button';
ccButton.parentNode = newTopBar;
autoplayToggle.parentNode = newTopBar;
settingsButton.parentNode = newTopBar;
newTopBar.children.push(autoplayToggle, ccButton, settingsButton);
// Re-point the stub's .player-controls-content to the fresh node.
Object.defineProperty(globalThis, '__controlsContent', { value: newContent, configurable: true });
const oldButtons = buttons.slice();
for (const b of oldButtons) if (b.parentNode) b.parentNode.removeChild(b);
assert.equal(queryAll('.ytp-subtitles-button').length, 0, 'precondition: no legacy CC class');
fire(docListeners, 'yt-navigate-finish', mainVideo);
buttons = allButtons();
assert.equal(buttons.length, 1, 'single PiP button after player re-render');
const portal2 = newContent.children.find((c) => c.getAttribute('data-onlyu-top-controls') === '1');
assert.ok(portal2, 'portal re-homed into the fresh .player-controls-content');
assert.equal(newContent.children[newContent.children.length - 1], portal2, 're-homed portal is the last child');
assert.equal(buttons[0].parentNode, portal2, 'PiP button placed in the re-homed portal');
assert.equal(ccButton.parentNode, portal2, 'CC button moved into the re-homed portal');
assert.equal(ccButton.getAttribute('data-onlyu-top-kind'), 'CC', 'CC found by its text and slotted');
assert.equal(autoplayToggle.parentNode, portal2, 'autoplay toggle re-slotted');
assert.equal(autoplayToggle.getAttribute('data-onlyu-top-kind'), 'autoplay', 'autoplay toggle untouched on re-insert');

// A hidden duplicate with the legacy class is ignored in favour of the visible CC control.
const hiddenCC = new FakeNode('button');
hiddenCC.className = 'ytp-subtitles-button';
hiddenCC.textContent = 'CC';
hiddenCC.visible = false;
assert.equal(hiddenCC.getClientRects().length, 0, 'precondition: hidden duplicate has no client rects');
assert.equal(hiddenCC.getAttribute('data-onlyu-top-kind'), null, 'hidden duplicate is not slotted');

// --- Presses show the whole controls group; control presses are still isolated -----------
//    The timeout-driven hide is exercised in the async block after the CSS checks.
{
  function press(type, target) {
    const ev = { type, target, stopped: false, stopPropagation() { this.stopped = true; }, preventDefault() {} };
    for (const fn of [...(docListeners[type] || [])]) fn(ev);
    return ev;
  }
  const portal3 = newContent.children.find((c) => c.getAttribute('data-onlyu-top-controls') === '1');
  const root = document.documentElement;
  assert.equal(root.getAttribute('data-onlyu-playback-controls'), 'shown', 'controls start shown (paused / before the first play)');
  // A video tap shows both groups on release (not on touch-down, so a scroll never flashes them).
  window.__onlyuTopControls.hide();
  assert.equal(root.getAttribute('data-onlyu-playback-controls'), 'hidden', 'precondition: controls hidden');
  assert.equal(portal3.getAttribute('data-onlyu-top-shown'), '0', 'precondition: top row hidden');
  fire(docListeners, 'pointerdown', mainVideo, { clientX: 100, clientY: 150 });
  assert.equal(root.getAttribute('data-onlyu-playback-controls'), 'hidden', 'video touch-down alone does not show the controls yet');
  fire(docListeners, 'pointerup', mainVideo, { clientX: 100, clientY: 150 });
  assert.equal(root.getAttribute('data-onlyu-playback-controls'), 'shown', 'video tap shows the playback controls');
  assert.equal(portal3.getAttribute('data-onlyu-top-shown'), '1', 'video tap shows the top row');
  // A drag that starts on the video is not a tap: it must not bring the controls up.
  window.__onlyuTopControls.hide();
  fire(docListeners, 'pointerdown', mainVideo, { clientX: 100, clientY: 150 });
  fire(docListeners, 'pointermove', mainVideo, { clientX: 130, clientY: 170 });
  fire(docListeners, 'pointerup', mainVideo, { clientX: 130, clientY: 170 });
  assert.equal(root.getAttribute('data-onlyu-playback-controls'), 'hidden', 'a swipe on the video does not show the controls');
  assert.equal(portal3.getAttribute('data-onlyu-top-shown'), '0', 'a swipe on the video does not show the top row');
  window.__onlyuTopControls.hide();
  // A tap on the background surface is a video tap too.
  fire(docListeners, 'pointerdown', backgroundNode);
  assert.equal(root.getAttribute('data-onlyu-playback-controls'), 'hidden', 'background touch-down alone does not show the controls yet');
  fire(docListeners, 'pointerup', backgroundNode);
  assert.equal(root.getAttribute('data-onlyu-playback-controls'), 'shown', 'background tap shows the controls');
  assert.equal(portal3.getAttribute('data-onlyu-top-shown'), '1', 'background tap shows the top row');
  // A press on YouTube's bottom chrome or a portal control also shows both groups (so the
  // top row is up whenever pause / play / skip is up) and never stops the control's handler.
  fire(docListeners, 'pointerdown', playButton);
  assert.equal(root.getAttribute('data-onlyu-playback-controls'), 'shown', 'play-button press keeps the controls shown');
  assert.equal(portal3.getAttribute('data-onlyu-top-shown'), '1', 'play-button press keeps the top row shown');
  fire(docListeners, 'pointerup', playButton);
  // The YouTube buttons carry capture-phase swallow handlers (installed by the script):
  // a press on them stops at the button itself.
  // The script installs a capture-phase swallow handler on each YouTube button it moves into
  // the portal (pointer/touch/mouse down+up); the harness can't see native capture dispatch, so
  // check the listeners were attached and calling them stops the press.
  const ccHandlers = (ccButton.listeners.pointerdown || []).concat(ccButton.listeners.touchstart || []);
  assert.ok(ccHandlers.length >= 1, 'slotted CC button has capture-phase press handlers attached');
  const ccPressEvent = { type: 'pointerdown', target: ccButton, stopped: false, stopPropagation() { this.stopped = true; }, preventDefault() {} };
  ccHandlers.forEach((fn) => fn(ccPressEvent));
  assert.equal(ccPressEvent.stopped, true, 'press on the slotted CC button is isolated (capture stopPropagation)');
  fire(docListeners, 'pointerdown', ccButton);
  assert.equal(portal3.getAttribute('data-onlyu-top-shown'), '1', 'a press on a portal control keeps the row shown');
  fire(docListeners, 'pointerup', ccButton);
  const pipPressEvent = { type: 'pointerdown', target: buttons[0], stopped: false, stopPropagation() { this.stopped = true; }, preventDefault() {} };
  (buttons[0].listeners.pointerdown || []).forEach((fn) => fn(pipPressEvent));
  assert.equal(pipPressEvent.stopped, true, 'press on the PiP button is isolated');
  // A press outside the player changes nothing.
  const outside = new FakeNode('div');
  fire(docListeners, 'pointerdown', outside);
  assert.equal(root.getAttribute('data-onlyu-playback-controls'), 'shown', 'outside presses leave the controls alone');
  // Clean up the timers armed by the releases above; the async block starts from a known state.
  window.__onlyuTopControls.show();
}
// --- Video taps via the YouTube touch surface: a non-control element inside the content
//     background is the video surface, a portal control is not.
{
  const bgChild = new FakeNode('div');
  bgChild.parentNode = backgroundNode;
  backgroundNode.children.push(bgChild);
  const portal4 = newContent.children.find((c) => c.getAttribute('data-onlyu-top-controls') === '1');
  window.__onlyuTopControls.hide();
  fire(docListeners, 'pointerdown', bgChild);
  fire(docListeners, 'pointerup', bgChild);
  assert.equal(document.documentElement.getAttribute('data-onlyu-playback-controls'), 'shown', 'a tap inside the player-background surface shows the controls');
  assert.equal(portal4.getAttribute('data-onlyu-top-shown'), '1', 'a tap inside the player-background surface shows the top row');
  window.__onlyuTopControls.show();
  fire(docListeners, 'pointerdown', settingsButton);
  assert.equal(portal4.getAttribute('data-onlyu-top-shown'), '1', 'a tap on a portal control keeps the row shown');
  fire(docListeners, 'pointerup', settingsButton);
  window.__onlyuTopControls.show();
}

// --- Onlyu's own controls are never shifted by the PiP spacing pass ---------------------
{
  const b = allButtons()[0];
  b.rect = { left: 45, top: 14, width: 40, height: 40 };
  chevronButton.rect = { left: 3, top: 14, width: 40, height: 40 };
  autoplayToggle.rect = { left: 168, top: 12, width: 72, height: 40 };
  fire(docListeners, 'yt-navigate-finish', mainVideo);
  // The portal sets `translate: none !important` (it positions the chevron with left/top);
  // the spacing pass must not add a horizontal translate to it.
  assert.ok(!chevronButton.style.props.translate || chevronButton.style.props.translate.value === 'none', 'chevron is not shifted by the PiP spacing pass');
  assert.ok(!logs().some((m) => /onlyu-miniplayer-chevron/.test(m) && /shifted control/.test(m)), 'no shift logged for the chevron');
  // Controls inside the portal are skipped by the spacing pass (portal sets translate none).
  assert.ok(!ccButton.style.props.translate || ccButton.style.props.translate.value === 'none', 'portal controls are not shifted by the PiP spacing pass');
}

// --- portal CSS ---------------------------------------------------------------------
{
  assert.ok(document.documentElement.classList.contains('onlyu-controls'), 'html.onlyu-controls set once the player exists');
  for (const id of Object.keys(styleNodes)) {
    const text = styleNodes[id].textContent || '';
    if (/onlyu-top-controls/.test(text)) {
      assert.ok(/\[data-onlyu-top-controls="1"\] \{[^}]*position: absolute !important; top: 0 !important; left: 0 !important; right: 0 !important; bottom: 0 !important/.test(text), 'the portal covers the overlay box');
      assert.ok(/\[data-onlyu-top-controls="1"\] \{[^}]*pointer-events: none !important/.test(text), 'the portal does not intercept the video surface');
      assert.ok(/\[data-onlyu-top-controls="1"\] \{[^}]*z-index: 2147483647 !important/.test(text), 'the portal tops the overlay stacking context');
      assert.ok(/\[data-onlyu-top-controls="1"\] > \[data-onlyu-top-kind\][^}]*pointer-events: auto !important/.test(text), 'portal controls are interactive');
      assert.ok(/player-top-controls[\s\S]*visibility: hidden/.test(text), "YouTube's own top bar is hidden while the portal owns the row");
      assert.ok(/\.player-controls-top,[\s\S]*visibility: hidden/.test(text), "YouTube's overlay top bar is hidden while the portal owns the row");
      assert.ok(/\[data-onlyu-top-shown="0"\][\s\S]*display: none/.test(text), 'the top row hides with the playback controls');
      assert.ok(/\[data-onlyu-playback-controls="hidden"\] \.player-controls-content:has\([\s\S]*opacity: 0 !important/.test(text), 'hidden mode fades the overlay content (YouTube chrome + top row)');
      assert.ok(/\[data-onlyu-playback-controls="hidden"\] \.player-controls-content:has\([\s\S]*pointer-events: none !important/.test(text), 'hidden mode lets taps fall through to the video');
      assert.ok(/\[data-onlyu-playback-controls="hidden"\] \.player-controls-content:has\([\s\S]*\* \{\s*pointer-events: none !important/.test(text), 'hidden mode disables every control descendant');
    }
  }
}

// --- Auto-hide state machine (real timers, ~1.2 s per hide window) ----------------------
{
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const root = document.documentElement;
  const shownBoth = (label) => {
    assert.equal(root.getAttribute('data-onlyu-playback-controls'), 'shown', label + ': playback controls shown');
    assert.equal(portalNode().getAttribute('data-onlyu-top-shown'), '1', label + ': top row shown');
  };
  const hiddenBoth = (label) => {
    assert.equal(root.getAttribute('data-onlyu-playback-controls'), 'hidden', label + ': playback controls hidden');
    assert.equal(portalNode().getAttribute('data-onlyu-top-shown'), '0', label + ': top row hidden');
  };

  // Playing with the controls up: both hide together after the ~1.2 s window.
  mainVideo.paused = false;
  window.__onlyuTopControls.show();
  fire(docListeners, 'play', mainVideo);
  await wait(1350);
  hiddenBoth('after play');

  // A tap on the playing video brings both groups up on release and re-arms the timer.
  fire(docListeners, 'pointerdown', mainVideo, { clientX: 100, clientY: 150 });
  hiddenBoth('video touch-down while hidden');
  fire(docListeners, 'pointerup', mainVideo, { clientX: 100, clientY: 150 });
  shownBoth('video tap while hidden');
  await wait(1350);
  hiddenBoth('after the post-tap delay');

  // Paused keeps both groups up (no timer) until playback resumes.
  mainVideo.paused = true;
  fire(docListeners, 'pause', mainVideo);
  shownBoth('paused');
  await wait(1350);
  shownBoth('still paused after the delay');
  mainVideo.paused = false;
  fire(docListeners, 'play', mainVideo);
  await wait(1350);
  hiddenBoth('after resuming playback');

  // An open settings menu suspends the hide; the retry hides once it closes.
  window.__onlyuTopControls.show();
  fire(docListeners, 'play', mainVideo);
  autohideMenu.visible = true;
  await wait(1350);
  shownBoth('settings menu open');
  autohideMenu.visible = false;
  await wait(450);
  hiddenBoth('after the settings menu closes');

  // Holding a control (for example scrubbing) suspends the hide; release re-arms it.
  window.__onlyuTopControls.show();
  fire(docListeners, 'play', mainVideo);
  fire(docListeners, 'pointerdown', playButton);
  await wait(1350);
  shownBoth('control held down');
  fire(docListeners, 'pointerup', playButton);
  await wait(1350);
  hiddenBoth('after releasing the control');

  // A settings-induced pause resumes only a previously playing video.
  let settingsResumes = 0;
  mainVideo.play = () => { settingsResumes++; mainVideo.paused = false; return Promise.resolve(); };
  mainVideo.paused = false;
  const watchUrl = 'https://m.youtube.com/watch?v=VIDEO000001';
  Object.assign(location, { origin: 'https://m.youtube.com', pathname: '/watch', search: '?v=VIDEO000001', href: watchUrl });
  fire(docListeners, 'pointerdown', settingsButton);
  autohideMenu.visible = true;
  location.href = watchUrl + '#bottom-sheet'; // YouTube adds this right after the click
  mainVideo.paused = true;
  fire(docListeners, 'pause', mainVideo);
  await wait(150);
  assert.equal(settingsResumes, 1, 'settings pause resumes playback');
  fire(docListeners, 'yt-navigate-start', playerNode);
  mainVideo.paused = true;
  fire(docListeners, 'pause', mainVideo);
  await wait(150);
  assert.equal(settingsResumes, 1, 'navigation cancels settings recovery');
  fire(docListeners, 'pointerdown', settingsButton);
  fire(docListeners, 'pause', mainVideo);
  await wait(150);
  assert.equal(settingsResumes, 1, 'opening settings while paused stays paused');
  autohideMenu.visible = false;

  // Real markup before our tagging, the dimmed area, and the cases that must not resume.
  const cog = new FakeNode('button');
  cog.className = 'icon-button player-settings-icon';
  cog.attrs['aria-label'] = 'Playback Settings';
  const scrim = new FakeNode('ytw-scrim');
  const sheet = new FakeNode('bottom-sheet-container');
  const matching = (node, pattern) => { node.closest = (selector) => (selector.includes(pattern) ? node : null); };
  matching(cog, '.player-settings-icon');
  matching(scrim, 'bottom-sheet-container');
  const pauseAfter = async (interfere) => {
    location.href = watchUrl;
    location.search = '?v=VIDEO000001';
    mainVideo.paused = false;
    fire(docListeners, 'pointerdown', cog);
    autohideMenu.visible = true;
    const before = settingsResumes;
    interfere();
    mainVideo.paused = true;
    fire(docListeners, 'pause', mainVideo);
    await wait(150);
    autohideMenu.visible = false;
    return settingsResumes - before;
  };
  assert.equal(await pauseAfter(() => {}), 1, 'untagged cog is recognised');
  assert.equal(await pauseAfter(() => fire(docListeners, 'pointerdown', scrim)), 1, 'tap on the dimmed area keeps the recovery');
  assert.equal(await pauseAfter(() => { location.search = '?v=VIDEO000002'; }), 0, 'another video is not resumed');
  assert.ok(logs().some((m) => /settings pause -> skipped \(page changed\)/.test(m)), 'skip reason is logged');
  assert.equal(await pauseAfter(() => window.__onlyuFs.cancelSettingsRecovery()), 0, 'cancel stops the recovery');
  window.__onlyuBg = { isLeaving: () => true };
  assert.equal(await pauseAfter(() => {}), 0, 'leaving the app is not resumed');
  delete window.__onlyuBg;
  window.__onlyuHandoff = { active: () => true };
  assert.equal(await pauseAfter(() => {}), 0, 'an active handoff is not resumed');
  delete window.__onlyuHandoff;
  assert.ok(logs().some((m) => /settings pause -> resuming/.test(m)), 'recovery is logged');

  // The controller logs the transitions for device diagnostics.
  assert.ok(logs().some((m) => /playback controls auto-hidden/.test(m)), 'auto-hide is logged');
  assert.ok(logs().some((m) => /playback controls shown/.test(m)), 'show is logged');
}

// --- YouTube creates its controls late: the first tap still shows the whole row --------------
{
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const root = document.documentElement;
  const lateButtons = [autoplayToggle, ccButton, settingsButton];
  const shown = () => root.getAttribute('data-onlyu-playback-controls');
  const mutate = () => { for (const callback of mutationCallbacks) callback([]); };
  const tap = () => {
    fire(docListeners, 'pointerdown', mainVideo, { clientX: 100, clientY: 150 });
    fire(docListeners, 'pointerup', mainVideo, { clientX: 100, clientY: 150 });
  };
  const addButtons = () => { for (const b of lateButtons) newTopBar.appendChild(b); };
  const removeButtons = () => {
    for (const b of lateButtons) {
      if (b.parentNode) b.parentNode.removeChild(b);
      for (const name of Object.keys(b.attrs)) if (name.startsWith('data-onlyu-top')) delete b.attrs[name];
    }
  };
  const assertRowComplete = (label) => {
    for (const b of lateButtons) assert.equal(b.parentNode, portalNode(), label + ': ' + b.className + ' is in the portal');
    assert.equal(shown(), 'shown', label + ': row still shown');
  };
  // Outlasts the retry budget (10 x 200 ms) after a new video.
  const exhaustRetries = async () => {
    fire(docListeners, 'yt-navigate-finish', mainVideo);
    await wait(2600);
  };
  mainVideo.paused = false;
  autohideMenu.visible = false;

  // Case 1: no overlay at all until the tap, then it arrives complete ~220 ms later.
  removeButtons();
  portalNode().parentNode.removeChild(portalNode());
  overlayMissing = true;
  await exhaustRetries();
  assert.equal(portalNode().parentNode, playerContainerNode, 'precondition: portal in the fallback host');
  window.__onlyuTopControls.hide();
  tap();
  await wait(220);
  overlayMissing = false;
  addButtons();
  mutate();
  await wait(1130); // 1350 ms after the tap, past the tap's own hide
  assertRowComplete('late overlay');
  await wait(550);
  assert.equal(shown(), 'hidden', 'late overlay: the row then hides');

  // Case 2: the overlay is there but its buttons come later, with no observer callback.
  removeButtons();
  await exhaustRetries();
  window.__onlyuTopControls.hide();
  tap();
  await wait(500);
  addButtons();
  await wait(850);
  assertRowComplete('late buttons');
  await wait(800);
  assert.equal(shown(), 'hidden', 'late buttons: the row then hides');
}

// --- Each tap on the video toggles the controls (§26) ------------------------------------
{
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const root = document.documentElement;
  const state = () => root.getAttribute('data-onlyu-playback-controls');
  const expect = (value, label) => {
    assert.equal(state(), value, label);
    assert.equal(portalNode().getAttribute('data-onlyu-top-shown'), value === 'shown' ? '1' : '0', label + ' (top row)');
  };
  const at = { clientX: 100, clientY: 150 };
  const touchAt = { touches: [{ clientX: 100, clientY: 150 }] };
  const send = (type, target, extra = at) => fire(docListeners, type, target, extra);
  const tap = (target) => { send('pointerdown', target); send('pointerup', target); };
  // The order iOS sends for one tap. The late mouse events may land on another element.
  const iosTap = (target, late = target) => {
    send('pointerdown', target);
    send('touchstart', target, touchAt);
    send('pointerup', target);
    send('touchend', target, {});
    send('mousedown', late);
    send('mouseup', late);
    send('click', late);
  };
  const child = (parent, className, tag = 'div') => {
    const node = new FakeNode(tag);
    node.className = className;
    node.parentNode = parent;
    parent.children.push(node);
    return node;
  };
  mainVideo.paused = false;
  autohideMenu.visible = false;

  window.__onlyuTopControls.hide();
  tap(mainVideo); expect('shown', 'first tap shows');
  tap(mainVideo); expect('hidden', 'second tap hides');
  tap(mainVideo); expect('shown', 'third tap shows');
  assert.ok(logs().some((m) => /playback controls hidden \(video-tap\)/.test(m)), 'tap hide is logged apart from auto-hide');

  await wait(750);
  window.__onlyuTopControls.hide();
  iosTap(mainVideo); expect('shown', 'iOS sequence from hidden toggles once');
  await wait(750);
  window.__onlyuTopControls.show();
  iosTap(backgroundNode, mainVideo); expect('hidden', 'iOS sequence from shown toggles once, late events on the video');
  await wait(750);
  window.__onlyuTopControls.show();
  iosTap(mainVideo, playButton); expect('hidden', 'late mouse events on a control do not bring the row back');

  await wait(750);
  window.__onlyuTopControls.hide();
  iosTap(mainVideo);
  await wait(200);
  iosTap(mainVideo); expect('hidden', 'two taps 200 ms apart toggle twice');

  const content = curContent();
  const middle = child(content, 'player-controls-middle');
  const strip = child(content, 'player-controls-bottom');
  for (const [label, node] of [['middle gap', middle], ['bottom strip', strip], ['overlay', overlayNode]]) {
    window.__onlyuTopControls.show();
    tap(node); expect('hidden', label + ' tap hides');
    tap(node); expect('shown', label + ' tap shows');
  }

  const scrubber = child(strip, 'bar', 'yt-progress-bar');
  const slider = child(strip, 'slider');
  slider.attrs.role = 'slider';
  for (const [label, node] of [['play button', playButton], ['scrubber', scrubber], ['slider', slider], ['CC', ccButton], ['settings', settingsButton]]) {
    window.__onlyuTopControls.show();
    tap(node); expect('shown', label + ' does not hide');
  }

  window.__onlyuTopControls.show();
  send('pointerdown', mainVideo);
  send('pointermove', mainVideo, { clientX: 130, clientY: 170 });
  send('pointerup', mainVideo, { clientX: 130, clientY: 170 });
  expect('shown', 'swipe while shown does not hide at release');
  send('pointerdown', mainVideo);
  await wait(850);
  send('pointerup', mainVideo);
  expect('shown', 'long press while shown does not hide at release');

  await wait(750);
  window.__onlyuTopControls.hide();
  send('click', mainVideo);
  expect('shown', 'a click with no press shows');

  mainVideo.paused = true;
  fire(docListeners, 'pause', mainVideo);
  tap(mainVideo); expect('hidden', 'paused: tap hides');
  await wait(1350);
  expect('hidden', 'paused: stays hidden');
  tap(mainVideo); expect('shown', 'paused: tap shows');
  tap(mainVideo);
  fire(docListeners, 'pause', mainVideo);
  expect('shown', 'a new pause shows');
  mainVideo.paused = false;
}

// End the PiP left from above, then run the fullscreen -> PiP decisions. Last in the file
// because they wait out real timers.
mainVideo._mode = 'inline';
fire(winListeners, 'leavepictureinpicture', mainVideo);
mainVideo._mode = 'fullscreen';
fire(winListeners, 'webkitbeginfullscreen', mainVideo);
// PiP from the fullscreen player's own button: kept while the app stays active.
let leaving = false;
window.__onlyuBg = { isLeaving: () => leaving };
mainVideo._mode = 'picture-in-picture';
fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
assert.equal(window.__onlyuFs.isDroppingPiP(), true, 'still deciding');
await new Promise((resolve) => setTimeout(resolve, 350));
assert.equal(mainVideo._mode, 'picture-in-picture', 'PiP button in fullscreen keeps PiP');
assert.equal(window.__onlyuFs.isDroppingPiP(), false);
fire(winListeners, 'leavepictureinpicture', mainVideo);

// The same entry while the app is being left becomes audio only.
mainVideo._mode = 'fullscreen';
fire(winListeners, 'webkitbeginfullscreen', mainVideo);
mainVideo._mode = 'picture-in-picture';
fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
leaving = true;
await new Promise((resolve) => setTimeout(resolve, 350));
assert.equal(mainVideo._mode, 'inline', 'PiP closed when leaving the app');
assert.equal(window.__onlyuFs.isDroppingPiP(), true, 'pauses from closing it are not the user\'s');
assert.equal(window.__onlyuFs.isPiPWanted(), false);
await new Promise((resolve) => setTimeout(resolve, 1550));
assert.equal(window.__onlyuFs.isDroppingPiP(), false);
fire(winListeners, 'webkitendfullscreen', mainVideo);
await new Promise((resolve) => setTimeout(resolve, 1150));

leaving = false; // back in the app

// --- No PiP button off video pages (§27) ------------------------------------------------
{
  const sweepPage = () => fire(docListeners, 'yt-page-data-updated', mainVideo);
  const pageFlag = () => document.documentElement.getAttribute('data-onlyu-watch-page');
  const dropButtons = () => { for (const b of allButtons()) b.parentNode.removeChild(b); };

  // A channel page: no video controls, only the player container, which can have a size.
  location.pathname = '/@channel';
  overlayMissing = true;
  dropButtons();
  sweepPage();
  assert.equal(allButtons().length, 0, 'no PiP button on a channel page');

  location.pathname = '/watch';
  overlayMissing = false;
  sweepPage();
  assert.equal(allButtons().length, 1, 'PiP button on a video page');
  assert.equal(pageFlag(), '1');

  location.pathname = '/@channel';
  sweepPage();
  assert.equal(allButtons().length, 0, 'leaving the video page removes the button');
  assert.equal(pageFlag(), '0');

  // YouTube's own buttons stay where they are while off a video page.
  const feedRow = new FakeNode('div');
  for (const b of [ccButton, settingsButton]) feedRow.appendChild(b);
  sweepPage();
  window.__onlyuTopControls.place();
  assert.equal(ccButton.parentNode, feedRow, 'CC is not moved off a video page');
  assert.equal(settingsButton.parentNode, feedRow, 'settings is not moved off a video page');
  const css = styleNodes['onlyu-pip-style'].textContent;
  assert.ok(css.includes('html[data-onlyu-watch-page="0"] [data-onlyu-top-controls="1"] { display: none !important; }'), 'top-controls layer hidden off video pages');

  location.pathname = '/watch';
  sweepPage();
  assert.equal(pageFlag(), '1');
  assert.equal(allButtons().length, 1, 'returning restores exactly one button');
  assert.equal(allButtons()[0].parentNode, portalNode(), 'button is back in the layer');
}

// --- YouTube left believing it is fullscreen (§31) --------------------------------------
{
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const sweepPage = () => fire(docListeners, 'yt-page-data-updated', mainVideo);
  const resetCalls = () => fauxCalls.filter((c) => c.value === false);
  const clear = () => { fauxCalls.length = 0; };
  delete window.__onlyuBg;
  mainVideo.paused = false;
  const enterThenPiP = async () => {
    mainVideo._mode = 'fullscreen';
    ytFullscreen = true;
    fire(winListeners, 'webkitbeginfullscreen', mainVideo);
    mainVideo._mode = 'picture-in-picture';
  };
  const closePiP = () => {
    mainVideo._mode = 'inline';
    fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
  };
  const assertReset = (label) => {
    assert.equal(ytFullscreen, false, label + ': YouTube state reset');
    assert.equal(resetCalls().length, 1, label + ': reset once');
    assert.equal(resetCalls()[0].fullscreenElement, null, label + ': fullscreenElement cleared before the call');
    assert.equal(document.fullscreenElement, null, label);
  };

  // Fullscreen -> PiP with the end event swallowed -> inline.
  await enterThenPiP();
  const swallowed = fire(winListeners, 'webkitendfullscreen', mainVideo);
  assert.equal(swallowed.stopped, true, 'precondition: end event swallowed');
  fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
  clear();
  await wait(1600);
  sweepPage();
  assert.equal(resetCalls().length, 0, 'no reset while in PiP');
  closePiP();
  await wait(400);
  assertReset('swallowed end event');
  assert.ok(logs().some((m) => /YouTube still thought it was fullscreen; reset \(/.test(m)), 'reset logged');

  // Fullscreen -> PiP with no end event at all.
  clear();
  await enterThenPiP();
  fire(winListeners, 'webkitpresentationmodechanged', mainVideo);
  await wait(1600);
  assert.equal(document.fullscreenElement, mainVideo, 'precondition: still recorded as fullscreen');
  closePiP();
  await wait(400);
  assertReset('no end event');

  // A tap on the video resets at once.
  clear();
  ytFullscreen = true;
  fire(docListeners, 'pointerdown', mainVideo, { clientX: 100, clientY: 150 });
  window.__onlyuTopControls.hide();
  fire(docListeners, 'pointerdown', mainVideo, { clientX: 100, clientY: 150 });
  fire(docListeners, 'pointerup', mainVideo, { clientX: 100, clientY: 150 });
  assertReset('video tap');

  // Real fullscreen is left alone.
  clear();
  mainVideo._mode = 'fullscreen';
  ytFullscreen = true;
  fire(winListeners, 'webkitbeginfullscreen', mainVideo);
  await wait(1600);
  sweepPage();
  assert.equal(fauxCalls.length, 0, 'no reset in real fullscreen');
  mainVideo._mode = 'inline';
  fire(winListeners, 'webkitendfullscreen', mainVideo);
  ytFullscreen = false;

  // A fullscreen that is still opening is not cancelled.
  await wait(1600);
  clear();
  window.__onlyuFs.enterFullscreen();
  ytFullscreen = true;
  sweepPage();
  assert.equal(fauxCalls.length, 0, 'no reset within 1.5 s of a fullscreen request');
  await wait(1600);
  sweepPage();
  assertReset('after the opening window');

  // Nothing to do when the state is correct, or the player lacks the methods.
  clear();
  sweepPage();
  assert.equal(fauxCalls.length, 0, 'no call when YouTube is already right');
  const { isFullscreen, setFauxFullscreen } = playerNode;
  delete playerNode.isFullscreen;
  delete playerNode.setFauxFullscreen;
  sweepPage();
  playerNode.isFullscreen = () => true;
  sweepPage();
  assert.equal(fauxCalls.length, 0, 'no call without the player methods');
  assert.ok(!logs().some((m) => /fullscreen state reset failed/.test(m)), 'missing methods are not an error');
  Object.assign(playerNode, { isFullscreen, setFauxFullscreen });

  assert.ok(styleNodes['onlyu-pip-style'].textContent.includes('html.onlyu-controls player-fullscreen-controls { display: none !important; }'), "YouTube's fullscreen panel is hidden");
}

// --- an unchanged top row is left alone (v0.3.6) -----------------------------------
{
  const place = () => window.__onlyuTopControls.place();
  const mutate = (records) => { for (const callback of mutationCallbacks) callback(records); };
  mainVideo._mode = 'inline';
  location.pathname = '/watch';
  for (const b of [autoplayToggle, ccButton, settingsButton]) if (b.parentNode !== portalNode()) container.appendChild(b);
  fire(docListeners, 'yt-navigate-finish', mainVideo);
  await new Promise((resolve) => setTimeout(resolve, 900));
  place();
  place();
  assert.equal(portalNode().children.filter((n) => n.getAttribute('data-onlyu-top-kind')).length, 4, 'precondition: full row');

  let writes = 0;
  let hitTests = 0;
  const count = () => {
    for (const node of portalNode().children) {
      if (node.style.counted) continue;
      node.style.counted = true;
      const set = node.style.setProperty;
      node.style.setProperty = function (...args) { writes += 1; return set.apply(this, args); };
    }
  };
  count();
  const fromPoint = document.elementFromPoint;
  document.elementFromPoint = (x, y) => { hitTests += 1; return fromPoint(x, y); };
  const reset = () => { writes = 0; hitTests = 0; };

  place();
  fire(docListeners, 'yt-page-data-updated', mainVideo);
  assert.equal(writes, 0, 'unchanged page: no style writes');
  assert.equal(hitTests, 0, 'unchanged page: no hit test');

  mutate([{ addedNodes: [{ nodeType: 3 }], removedNodes: [{ nodeType: 3 }] }]);
  place();
  assert.equal(writes, 0, 'a text-only update does not place again');

  mutate([{ addedNodes: [{ nodeType: 1 }], removedNodes: [] }]);
  place();
  assert.ok(writes > 0, 'an added element gets a full pass');
  assert.equal(hitTests, 0, 'no hit test when nothing moved');

  reset();
  ccButton.setAttribute('style', 'left: 0');
  place();
  assert.ok(writes > 0, 'a restyled control is placed again');

  reset();
  fire(winListeners, 'resize', window);
  assert.ok(writes > 0, 'resize always does a full pass');

  reset();
  const width = playerNode.rect.width;
  playerNode.rect.width = width + 100;
  place();
  assert.ok(writes > 0 && hitTests > 0, 'a new player size is placed and hit tested');
  playerNode.rect.width = width;

  reset();
  // YouTube re-renders one button. A pass too soon to rescan must not forget it.
  container.appendChild(settingsButton);
  place();
  await new Promise((resolve) => setTimeout(resolve, 900));
  place();
  assert.equal(settingsButton.parentNode, portalNode(), 'a re-rendered button is placed again');

  document.elementFromPoint = fromPoint;

  // Nobody can see the row while the app is away: nothing is placed until it returns.
  window.__onlyuBg = { isLeaving: () => true };
  container.appendChild(settingsButton);
  reset();
  place();
  fire(winListeners, 'resize', window);
  fire(docListeners, 'yt-navigate-finish', mainVideo);
  assert.equal(writes, 0, 'no placement while leaving');
  assert.equal(settingsButton.parentNode, container, 'button left where YouTube put it');
  window.__onlyuBg = { isLeaving: () => false };
  window.__onlyuFs.placeControls();
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(settingsButton.parentNode, portalNode(), 'placed on return');
  delete window.__onlyuBg;
}

// --- the five-button row (v0.3.8): native player after the chevron ----------------
{
  const portal = portalNode();
  const nativeButton = new FakeNode('button');
  nativeButton.className = 'onlyu-native-button';
  nativeButton.attrs['data-onlyu-native-button'] = '1';
  // Earlier cases rebuild the portal; put the chevron back as miniplayer.js would.
  portal.appendChild(chevronButton);
  portal.appendChild(nativeButton);
  window.__onlyuFs.placeControls();
  await new Promise((resolve) => setTimeout(resolve, 900));
  window.__onlyuFs.placeControls();

  assert.equal(nativeButton.getAttribute('data-onlyu-top-kind'), 'native');
  assert.equal(nativeButton.style.props.left.value, '60px', 'after the chevron');
  assert.equal(nativeButton.style.props.top.value, '8px', 'on the row');
  const boxes = portal.children
    .filter((node) => node.getAttribute('data-onlyu-top-kind'))
    .map((node) => ({
      kind: node.getAttribute('data-onlyu-top-kind'),
      left: parseFloat(node.style.props.left.value),
      width: parseFloat(node.style.props.width.value),
    }))
    .sort((a, b) => a.left - b.left);
  assert.deepEqual(boxes.map((b) => b.kind).slice(0, 2), ['chevron', 'native']);
  assert.equal(boxes.length, 6, 'chevron, native, autoplay, CC, settings, PiP');
  for (let i = 1; i < boxes.length; i++) {
    assert.ok(boxes[i].left >= boxes[i - 1].left + boxes[i - 1].width, boxes[i].kind + ' does not overlap ' + boxes[i - 1].kind);
  }
}

// --- the native player takes full screen (v0.3.9, §44) ------------------------------
{
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const routes = {
    'requestFullscreen': () => new FakeElement('div').requestFullscreen(),
    'fs.enterFullscreen': () => window.__onlyuFs.enterFullscreen(),
    'webkitEnterFullscreen': () => mainVideo.webkitEnterFullscreen(),
    'webkitEnterFullScreen': () => mainVideo.webkitEnterFullScreen(),
    'webkitSetPresentationMode': () => mainVideo.webkitSetPresentationMode('fullscreen'),
  };
  mainVideo._mode = 'inline';
  location.pathname = '/watch';
  await wait(1600);
  let active = true;
  let asked = 0;
  window.__onlyuNativePlayer = { fullscreen: () => { asked += 1; return active; } };

  for (const [name, request] of Object.entries(routes)) {
    mainVideo.fullscreenCalls = 0;
    mainVideo.nativeSetPMCalls.length = 0;
    asked = 0;
    fauxCalls.length = 0;
    ytFullscreen = true;
    await request();
    assert.equal(asked, 1, name + ': the native player is asked once');
    assert.equal(mainVideo.fullscreenCalls, 0, name + ': the web video is not sent to iOS full screen');
    assert.equal(mainVideo.nativeSetPMCalls.length, 0, name + ': its presentation mode is untouched');
    assert.equal(document.fullscreenElement, null, name + ': no fullscreen element');
    await wait(400);
    assert.deepEqual(fauxCalls.map((c) => c.value), [false], name + ": YouTube's fullscreen state is reset");
  }

  active = false;
  for (const [name, request] of Object.entries(routes)) {
    mainVideo.fullscreenCalls = 0;
    mainVideo.nativeSetPMCalls.length = 0;
    await request();
    if (name === 'webkitSetPresentationMode') {
      assert.deepEqual(mainVideo.nativeSetPMCalls, ['fullscreen'], name + ': web player as before');
    } else {
      assert.equal(mainVideo.fullscreenCalls, 1, name + ': web player as before');
    }
    mainVideo._mode = 'inline';
    fire(winListeners, 'webkitendfullscreen', mainVideo);
  }
  delete window.__onlyuNativePlayer;
}

console.log('fullscreen.js harness: all checks passed');
process.exit(0);
