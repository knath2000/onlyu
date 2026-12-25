// Node harness for Onlyu/Scripts/queue-bridge.js (docs/USERSCRIPTS.md §5).
// Run: node scripts/tests/queue-bridge.test.mjs Onlyu/Scripts/queue-bridge.js
// Focus: queue actions injected at the top of YouTube's three-dot video menu (new list style,
// old bottom-sheet style, watch action bar), video metadata extraction, the queue bridge
// message, ignoring feed hover-preview players and non-video sheets, player event tracking,
// window.__onlyuQueue probe, passive frames.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
const messages = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- minimal selector engine ------------------------------------------------------
function parseSimple(part) {
  const out = { tag: null, id: null, classes: [], attrs: [], nots: [] };
  const re = /([#.]?[\w-]+)|\[([^\]]+)\]|:not\(([^)]*)\)/g;
  let m;
  while ((m = re.exec(part))) {
    if (m[1]) {
      if (m[1].startsWith('#')) out.id = m[1].slice(1);
      else if (m[1].startsWith('.')) out.classes.push(m[1].slice(1));
      else out.tag = m[1].toLowerCase();
    } else if (m[2]) {
      const am = m[2].match(/^([\w-]+)(?:(\*|\^)?=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/);
      if (am) out.attrs.push({ name: am[1], op: am[2] || null, value: am[3] ?? am[4] ?? am[5] ?? null });
    } else if (m[3]) {
      out.nots.push(parseSimple(m[3]));
    }
  }
  return out;
}
function matchesSimple(node, simple) {
  if (!node || !node.tagName) return false;
  if (simple.tag && node.tagName.toLowerCase() !== simple.tag) return false;
  if (simple.id && node.id !== simple.id) return false;
  const cls = String(node.className || '').split(/\s+/).filter(Boolean);
  for (const c of simple.classes) if (!cls.includes(c)) return false;
  for (const a of simple.attrs) {
    const val = node.getAttribute(a.name);
    if (val == null) return false;
    if (a.op === '*' && !val.includes(a.value)) return false;
    if (a.op === '^' && !val.startsWith(a.value)) return false;
    if (!a.op && a.value != null && val !== a.value) return false;
  }
  for (const n of simple.nots) if (matchesSimple(node, n)) return false;
  return true;
}
function splitSelectorList(selector) {
  const parts = [];
  let cur = '';
  let depth = 0;
  for (const ch of String(selector)) {
    if (ch === '[' || ch === '(') depth += 1;
    if (ch === ']' || ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; } else { cur += ch; }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
function matchesSelector(node, selector) {
  for (const one of splitSelectorList(selector)) {
    const chain = one.split(/\s+/).filter(Boolean);
    if (!chain.length) continue;
    if (!matchesSimple(node, parseSimple(chain[chain.length - 1]))) continue;
    let i = chain.length - 2;
    let cur = node.parentNode;
    while (i >= 0 && cur) {
      if (matchesSimple(cur, parseSimple(chain[i]))) i -= 1;
      cur = cur.parentNode;
    }
    if (i < 0) return true;
  }
  return false;
}

// --- fake DOM ---------------------------------------------------------------------
class El {
  constructor(tag, opts = {}) {
    this.tagName = String(tag).toUpperCase();
    this.parentNode = null;
    this.children = [];
    this.attrs = {};
    this._text = opts.text || '';
    this._listeners = {};
    this._className = opts.className || '';
    this.id = opts.id || '';
    this._display = opts.display || 'block';
    this._visibility = opts.visibility || 'visible';
    this._rect = opts.rect || { left: 10, top: 20, width: 120, height: 48 };
    this.style = { maxHeight: opts.maxHeight || '', cssText: '' };
    for (const [k, v] of Object.entries(opts.attrs || {})) this.attrs[k] = String(v);
    if (opts.role) this.attrs.role = opts.role;
    if (opts.ariaLabel) this.attrs['aria-label'] = opts.ariaLabel;
    if (opts.href) this.attrs.href = opts.href;
    for (const child of opts.children || []) this.appendChild(child);
    if (opts.onClick) this._onClick = opts.onClick;
  }
  get className() { return this._className; }
  set className(v) { this._className = String(v || ''); this.attrs.class = this._className; }
  get parentElement() { return this.parentNode; }
  get firstChild() { return this.children[0] || null; }
  get firstElementChild() { return this.children[0] || null; }
  get textContent() {
    if (this.children.length) return this.children.map((c) => c.textContent).join(' ');
    return this._text;
  }
  set textContent(v) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._text = String(v == null ? '' : v);
  }
  get innerText() { return this.textContent; }
  getAttribute(name) {
    if (name === 'class') return this._className || null;
    if (name === 'id') return this.id || null;
    return name in this.attrs ? this.attrs[name] : null;
  }
  setAttribute(name, value) {
    if (name === 'class') { this.className = value; return; }
    if (name === 'id') { this.id = String(value); return; }
    this.attrs[name] = String(value);
  }
  hasAttribute(name) {
    if (name === 'class') return !!this._className;
    if (name === 'id') return !!this.id;
    return name in this.attrs;
  }
  removeAttribute(name) {
    if (name === 'class') { this._className = ''; delete this.attrs.class; return; }
    if (name === 'id') { this.id = ''; return; }
    delete this.attrs[name];
  }
  _detach() {
    if (this.parentNode) {
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    }
  }
  appendChild(child) {
    child._detach();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    child._detach();
    let i = this.children.indexOf(ref);
    if (i < 0) i = this.children.length;
    child.parentNode = this;
    this.children.splice(i, 0, child);
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  replaceChild(newChild, oldChild) {
    const i = this.children.indexOf(oldChild);
    newChild._detach();
    oldChild.parentNode = null;
    if (i >= 0) { this.children.splice(i, 1, newChild); newChild.parentNode = this; }
    return oldChild;
  }
  cloneNode(deep) {
    const copy = new El(this.tagName, {
      text: this._text,
      className: this._className,
      id: this.id,
      display: this._display,
      visibility: this._visibility,
      rect: this._rect,
      attrs: { ...this.attrs },
    });
    copy.style = { maxHeight: this.style.maxHeight, cssText: this.style.cssText };
    if (deep) for (const child of this.children) copy.appendChild(child.cloneNode(true));
    return copy;
  }
  addEventListener(type, fn, capture) {
    (this._listeners[type] ||= []).push({ fn, capture: capture !== false && capture !== undefined ? !!capture : false });
  }
  getBoundingClientRect() {
    const r = this._rect;
    return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.left + r.width, bottom: r.top + r.height, x: r.left, y: r.top };
  }
  matches(selector) { return matchesSelector(this, selector); }
  closest(selector) {
    let n = this;
    while (n && n.tagName) {
      if (matchesSelector(n, selector)) return n;
      n = n.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  click() {
    if (this.tagName === 'A') anchorClicks.push({ href: this.getAttribute('href'), target: this });
    // Capture path: document -> ... -> this (ancestors first), then target listeners.
    const path = [];
    let n = this;
    while (n && n.tagName) { path.unshift(n); n = n.parentNode; }
    const event = {
      type: 'click',
      target: this,
      defaultPrevented: false,
      stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = true; },
    };
    for (const fn of [...(docListeners.click || [])]) {
      fn(event);
      if (event.stopped) break;
    }
    if (!event.stopped) {
      for (const node of path) {
        for (const { fn } of [...(node._listeners.click || [])]) {
          fn(event);
          if (event.stopped) break;
        }
        if (event.stopped) break;
      }
    }
    if (this._onClick) this._onClick(this);
    return event;
  }
}

const anchorClicks = [];
const docListeners = {};
const root = new El('html');
const body = new El('body');
root.appendChild(body);
body.parentNode = root;

const documentStub = {
  title: 'YouTube',
  documentElement: root,
  body,
  createElement(tag) { return new El(tag); },
  createElementNS(ns, tag) { const el = new El(tag); el.namespaceURI = ns; return el; },
  addEventListener(type, fn, capture) { (docListeners[type] ||= []).push(fn); },
  querySelector(sel) { return root.querySelector(sel); },
  querySelectorAll(sel) { return root.querySelectorAll(sel); },
  getElementById(id) { return root.querySelector('#' + id); },
};

let hrefValue = 'https://m.youtube.com/';
const locationStub = {
  get href() { return hrefValue; },
  set href(v) { hrefValue = String(v); locationAssignments.push(String(v)); },
  get origin() { return new URL(hrefValue).origin; },
  get pathname() { return new URL(hrefValue).pathname; },
  get search() { return new URL(hrefValue).search; },
  get hostname() { return new URL(hrefValue).hostname; },
};
const locationAssignments = [];

globalThis.window = globalThis;
globalThis.top = globalThis;
globalThis.location = locationStub;
globalThis.document = documentStub;
globalThis.Element = El;
globalThis.URLSearchParams = URLSearchParams;
globalThis.getComputedStyle = (el) => ({ display: el._display, visibility: el._visibility });
globalThis.MutationObserver = class { observe() {} };
globalThis.window.webkit = { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } };
// Capture the 300 ms sweep without keeping the event loop alive.
let sweepFn = null;
globalThis.setInterval = (fn) => { sweepFn = fn; return 1; };

// --- build fake YouTube page ------------------------------------------------------
function makeSvgIcon() {
  const svg = new El('svg');
  const path = new El('path');
  path.setAttribute('d', 'M0 0h24v24H0z');
  svg.appendChild(path);
  const div = new El('div');
  div.appendChild(svg);
  const span = new El('span', { className: 'yt-icon-shape' });
  span.appendChild(div);
  const icon = new El('c3-icon');
  icon.appendChild(span);
  return icon;
}

// Watch player lives in a body-level container; on a non-watch page (home) the same kind
// of container is YouTube's hover-preview portal (no `sticky-player` class).
const previewPortal = new El('div', { id: 'player-container-id', className: 'player-container' });
const previewApi = new El('div', { id: 'player', className: 'player-api' });
const previewPlayer = new El('div', { id: 'movie_player', className: 'html5-video-player' });
const previewVideo = new El('video', { className: 'video-stream html5-main-video' });
previewVideo.paused = true; previewVideo.currentTime = 3; previewVideo.duration = 10; previewVideo.playbackRate = 1;
previewPlayer.appendChild(previewVideo);
previewApi.appendChild(previewPlayer);
previewPortal.appendChild(previewApi);
body.appendChild(previewPortal);

// Real watch player (hidden until we switch to the watch page).
const watchContainer = new El('div', { id: 'player-container-id', className: 'player-container sticky-player' });
const watchApi = new El('div', { id: 'player', className: 'player-api' });
const watchPlayer = new El('div', { id: 'movie_player', className: 'html5-video-player' });
const mainVideo = new El('video', { className: 'video-stream html5-main-video' });
mainVideo.paused = false; mainVideo.currentTime = 12; mainVideo.duration = 213; mainVideo.playbackRate = 1;
mainVideo.play = () => { mainVideo.paused = false; return Promise.resolve(); };
mainVideo.pause = () => { mainVideo.paused = true; };
const playerCalls = { playVideo: 0, pauseVideo: 0, seekTo: [], setPlaybackRate: [], loadVideoByPlayerVars: 0 };
watchPlayer.getVideoData = () => ({ video_id: 'WATCHVIDEO1', title: 'Watching Now', author: 'Watch Channel' });
watchPlayer.getDuration = () => mainVideo.duration;
watchPlayer.getPlayerState = () => (mainVideo.paused ? 2 : 1);
watchPlayer.playVideo = () => { playerCalls.playVideo += 1; mainVideo.paused = false; };
watchPlayer.pauseVideo = () => { playerCalls.pauseVideo += 1; mainVideo.paused = true; };
watchPlayer.seekTo = (s, allowSeekAhead) => { playerCalls.seekTo.push([s, allowSeekAhead]); mainVideo.currentTime = s; };
watchPlayer.setPlaybackRate = (r) => { playerCalls.setPlaybackRate.push(r); mainVideo.playbackRate = r; };
watchPlayer.loadVideoByPlayerVars = () => { playerCalls.loadVideoByPlayerVars += 1; };
watchPlayer.querySelector = (sel) => (matchesSelector(mainVideo, sel) ? mainVideo : El.prototype.querySelector.call(watchPlayer, sel));
watchPlayer.querySelectorAll = (sel) => El.prototype.querySelectorAll.call(watchPlayer, sel);
watchPlayer.contains = (node) => { let n = node; while (n) { if (n === watchPlayer) return true; n = n.parentNode; } return false; };
watchApi.appendChild(watchPlayer);
watchContainer.appendChild(watchApi);

// Video A: home-feed lockup (new-style renderer).
const rowA = new El('yt-lockup-view-model', { className: 'ytLockupViewModelWrapper' });
const lockupInnerA = new El('div', { className: 'ytLockupViewModelHost ytLockupViewModelVertical content-id-AAAAAAAAAAA' });
const titleLinkA = new El('a', { className: 'ytButtonOrAnchorHost ytLockupMetadataViewModelTitle', href: '/watch?v=AAAAAAAAAAA', text: 'Alpha Video Title' });
const metaRowA = new El('yt-content-metadata-view-model', { className: 'ytContentMetadataViewModelHost' });
metaRowA.appendChild(new El('span', { className: 'ytAttributedStringHost ytContentMetadataViewModelMetadataText', text: 'Alpha Channel' }));
const badgeA = new El('div', { className: 'ytThumbnailBottomOverlayViewModelBadgeContainer' });
badgeA.appendChild(new El('div', { className: 'ytBadgeShapeText', text: '3:28' }));
const menuBtnA = new El('button', { ariaLabel: 'More actions', className: 'ytSpecButtonShapeNextHost' });
const lockupMetaA = new El('yt-lockup-metadata-view-model', { className: 'ytLockupMetadataViewModelHost' });
lockupMetaA.appendChild(titleLinkA);
lockupMetaA.appendChild(metaRowA);
lockupMetaA.appendChild(menuBtnA);
lockupInnerA.appendChild(lockupMetaA);
lockupInnerA.appendChild(badgeA);
rowA.appendChild(lockupInnerA);
body.appendChild(rowA);

// Video B: watch "Up next" row (old-style renderer).
const rowB = new El('ytm-video-with-context-renderer', { className: 'item adaptive-feed-item' });
const mediaB = new El('ytm-media-item');
const thumbLinkB = new El('a', { href: '/watch?v=BBBBBBBBBBB', className: 'media-item-thumbnail-container' });
const overlayB = new El('ytm-thumbnail-overlay-time-status-renderer', { className: 'ytmThumbnailOverlayTimeStatusRendererHost' });
overlayB.appendChild(new El('div', { className: 'ytBadgeShapeText', text: '12:05' }));
const headlineB = new El('h3', { className: 'media-item-headline', text: 'Beta Video Title' });
const bylineB = new El('span', { className: 'ytmBadgeAndBylineRendererItemByline' });
bylineB.appendChild(new El('span', { className: 'ytAttributedStringHost', text: 'Beta Channel' }));
const menuBtnB = new El('button', { ariaLabel: 'Action menu', className: 'ytSpecButtonShapeNextHost' });
mediaB.appendChild(thumbLinkB);
mediaB.appendChild(overlayB);
mediaB.appendChild(headlineB);
mediaB.appendChild(bylineB);
mediaB.appendChild(menuBtnB);
rowB.appendChild(mediaB);
body.appendChild(rowB);

// A "More actions" button that is not attached to any video (channel shelf): no context.
const nonVideoRow = new El('div', { className: 'channel-shelf' });
const channelMenuBtn = new El('button', { ariaLabel: 'More actions' });
nonVideoRow.appendChild(channelMenuBtn);
body.appendChild(nonVideoRow);

// Watch action bar (hidden until watch page).
const actionBar = new El('yt-compactify-video-action-bar-view-model');
const actionBarMenuBtn = new El('button', { ariaLabel: 'More actions' });
actionBar.appendChild(actionBarMenuBtn);
body.appendChild(actionBar);
actionBar._display = 'none'; // not visible; .click() still triggers the capture handler in fake DOM

// --- sheet builders ---------------------------------------------------------------
let scrimClicks = 0;
function makeScrimAndAttach(sheetWrapper) {
  const holder = new El('div', { className: 'sheet-holder' });
  const scrim = new El('ytw-scrim', { className: 'ytWebScrimHost ytWebScrimHostBottomSheet', rect: { left: 0, top: 0, width: 390, height: 844 } });
  scrim._onClick = () => { scrimClicks += 1; holder.removeChild(sheetWrapper); };
  holder.appendChild(scrim);
  holder.appendChild(sheetWrapper);
  body.appendChild(holder);
  return holder;
}

function makeNewStyleSheet(rowLabels, opts = {}) {
  const wrapper = new El('div', {
    className: 'ytSpecBottomSheetLayoutContentWrapper',
    id: 'content-wrapper',
    maxHeight: opts.maxHeight || '144px',
    rect: { left: 8, top: 676, width: 374, height: 144 },
  });
  const inner = new El('div', { className: 'ytSpecBottomSheetLayoutBottomSheetContent' });
  const list = new El('yt-list-view-model', { className: 'ytListViewModelHost', role: 'menu' });
  for (const label of rowLabels) {
    const item = new El('yt-list-item-view-model', { className: 'ytListItemViewModelHost', role: 'presentation' });
    const layout = new El('div', { className: 'ytListItemViewModelLayoutWrapper ytListItemViewModelContainer ytListItemViewModelTappable' });
    const main = new El('div', { className: 'ytListItemViewModelMainContainer' });
    const image = new El('div', { className: 'ytListItemViewModelImageContainer ytListItemViewModelLeading' });
    image.appendChild(makeSvgIcon());
    main.appendChild(image);
    // Signed-out rows are anchors: the injected rows must still become <button>s.
    const clickable = new El('a', {
      className: 'ytButtonOrAnchorHost ytButtonOrAnchorAnchor ytListItemViewModelButtonOrAnchor ytListItemViewModelTextWrapper',
      role: 'menuitem',
      href: 'https://accounts.google.com/ServiceLogin',
    });
    const titleWrap = new El('div');
    const titleInner = new El('div', { className: 'ytListItemViewModelTitleWrapper' });
    titleInner.appendChild(new El('span', { className: 'ytAttributedStringHost ytListItemViewModelTitle ytAttributedStringWhiteSpacePreWrap', role: 'text', text: label }));
    titleWrap.appendChild(titleInner);
    clickable.appendChild(titleWrap);
    main.appendChild(clickable);
    layout.appendChild(main);
    item.appendChild(layout);
    list.appendChild(item);
  }
  inner.appendChild(list);
  wrapper.appendChild(inner);
  const holder = makeScrimAndAttach(wrapper);
  return { holder, wrapper, list };
}

function makeOldStyleSheet(rowLabels) {
  const wrapper = new El('div', {
    className: 'ytSpecBottomSheetLayoutContentWrapper',
    id: 'content-wrapper',
    maxHeight: `${rowLabels.length * 48}px`,
    rect: { left: 8, top: 600, width: 374, height: rowLabels.length * 48 },
  });
  const inner = new El('div', { className: 'ytSpecBottomSheetLayoutBottomSheetContent' });
  const list = new El('div', { className: 'bottom-sheet-media-menu-item' });
  for (const label of rowLabels) {
    const navRow = new El('ytm-menu-navigation-item-renderer');
    const menuItem = new El('ytm-menu-item');
    const button = new El('button', { className: 'menu-item-button' });
    button.appendChild(makeSvgIcon());
    button.appendChild(new El('span', { className: 'ytAttributedStringHost', role: 'text', text: label }));
    menuItem.appendChild(button);
    navRow.appendChild(menuItem);
    list.appendChild(navRow);
  }
  inner.appendChild(list);
  wrapper.appendChild(inner);
  const holder = makeScrimAndAttach(wrapper);
  return { holder, wrapper, list };
}

function queueMessages() { return messages.filter((m) => m.type === 'queue'); }
function playerMessages(event) { return messages.filter((m) => m.type === 'player' && (!event || m.event === event)); }
function logMessages() { return messages.filter((m) => m.type === 'log').map((m) => `${m.level}: ${m.message}`); }

// =====================================================================================
// Install on the home page
// =====================================================================================
vm.runInThisContext(code, { filename: 'queue-bridge.js' });
assert.ok(sweepFn, 'sweep interval registered');

assert.ok(
  messages.some((m) => m.type === 'scriptInstalled' && m.script === 'queue-bridge' && m.version === '0.4.0'),
  'scriptInstalled posted with version 0.4.0'
);
const api = window.__onlyuQueue;
assert.equal(api.version, '0.4.0', 'API version');
for (const fn of ['probe', 'getState']) {
  assert.equal(typeof api[fn], 'function', `window.__onlyuQueue.${fn} available`);
}
assert.equal(messages.filter((m) => m.type === 'navigation').length, 1, 'initial navigation message posted');
assert.equal(messages.filter((m) => m.type === 'navigation')[0].url, 'https://m.youtube.com/', 'initial navigation URL');

// Feed hover-preview portal (no sticky-player) must never be treated as the main player.
assert.equal(api.getState().videoId, null, 'home page has no now-playing video (preview portal ignored)');

// =====================================================================================
// New-style sheet: three-dot menu on home-feed row A
// =====================================================================================
let sheet = makeNewStyleSheet(['Save to Watch Later', 'Save to playlist', 'Share']);
// Context only comes from tapping a three-dot button right before the sheet opens.
sweepFn();
assert.equal(sheet.wrapper.querySelectorAll('[data-onlyu-queue-action]').length, 0, 'no injection without a tapped three-dot context');

scrimClicks = 0;
sheet.holder.removeChild(sheet.wrapper);
body.removeChild(sheet.holder);

menuBtnA.click(); // capture handler records video A as the menu context
sheet = makeNewStyleSheet(['Save to Watch Later', 'Save to playlist', 'Share']);
sweepFn();

let ours = sheet.wrapper.querySelectorAll('[data-onlyu-queue-action]');
assert.equal(ours.length, 2, 'both queue actions injected');
let listKids = sheet.list.children;
assert.equal(listKids[0].getAttribute('data-onlyu-queue-action'), 'next', '"Play next in queue" is the first row');
assert.equal(listKids[1].getAttribute('data-onlyu-queue-action'), 'last', '"Play last in queue" is the second row');
assert.equal(listKids.length, 5, 'original three rows kept after the injected ones');
assert.equal(listKids[2].textContent.trim(), 'Save to Watch Later', 'original rows follow in order');
assert.equal(sheet.wrapper.style.maxHeight, 'none', 'sheet wrapper max-height relaxed so the taller sheet is not clipped');
assert.equal(sheet.wrapper.getAttribute('data-onlyu-queue-for'), 'AAAAAAAAAAA', 'sheet marked with its video id');

const nextBtn = ours[0].querySelector('[role="menuitem"]');
const lastBtn = ours[1].querySelector('[role="menuitem"]');
assert.equal(nextBtn.tagName, 'BUTTON', 'injected clickable is a <button> (template anchor replaced; never navigates)');
assert.equal(nextBtn.getAttribute('role'), 'menuitem', 'injected button keeps role=menuitem');
assert.equal(nextBtn.className.includes('ytButtonOrAnchorButton'), true, 'anchor class swapped to button class');
assert.equal(nextBtn.className.includes('ytButtonOrAnchorAnchor'), false, 'anchor-only class removed');
assert.equal(nextBtn.textContent.trim(), 'Play next in queue', 'next label matches YouTube Premium wording');
assert.equal(lastBtn.textContent.trim(), 'Play last in queue', 'last label matches YouTube Premium wording');
assert.equal(ours[0].querySelector('svg path').getAttribute('d'), 'M3 10h11v2H3v-2zm0-4h11v2H3V6zm0 8h7v2H3v-2zm13-1v8l6-4-6-4z', 'next icon path replaced');
assert.equal(ours[1].querySelector('svg path').getAttribute('d'), 'M14 10H2v2h12v-2zm0-4H2v2h12V6zM2 16h8v-2H2v2zm16-4v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4z', 'last icon path replaced');
assert.ok(logMessages().some((m) => /queue actions injected \(list\) for AAAAAAAAAAA "Alpha Video Title"/.test(m)), 'injection logged');

// Re-sweeping must not duplicate our rows.
sweepFn();
sweepFn();
assert.equal(sheet.list.children.length, 5, 'sweep does not duplicate injected rows');
assert.equal(sheet.wrapper.querySelectorAll('[data-onlyu-queue-action]').length, 2, 'still exactly two injected rows');

// --- tapping "Play last in queue" on row A (home feed, nothing playing) ---
messages.length = 0;
lastBtn.click();
let queued = queueMessages();
assert.equal(queued.length, 1, 'queue message posted');
assert.equal(queued[0].action, 'addLast', 'action addLast');
assert.deepEqual(queued[0].video, {
  videoId: 'AAAAAAAAAAA',
  title: 'Alpha Video Title',
  channel: 'Alpha Channel',
  duration: 208,
  thumbnailURL: 'https://i.ytimg.com/vi/AAAAAAAAAAA/hqdefault.jpg',
}, 'video metadata extracted from the home lockup');
assert.equal(scrimClicks, 1, 'sheet closed via scrim click after queueing');
assert.ok(!sheet.holder.children.includes(sheet.wrapper), 'sheet removed from its holder after close');

// Context is cleared after queueing: reopening a sheet without tapping a three-dot does nothing.
sheet = makeNewStyleSheet(['Save to playlist', 'Share']);
sweepFn();
assert.equal(sheet.wrapper.querySelectorAll('[data-onlyu-queue-action]').length, 0, 'context cleared after queueing');
body.removeChild(sheet.holder);

// =====================================================================================
// Non-video sheets inside the context TTL are never touched
// =====================================================================================
menuBtnA.click(); // fresh context = video A
const picker = makeNewStyleSheet(['My Playlist', 'New playlist']);
sweepFn();
assert.equal(picker.wrapper.querySelectorAll('[data-onlyu-queue-action]').length, 0, 'playlist picker sheet is not a video menu');
assert.equal(picker.wrapper.style.maxHeight, '144px', 'non-video sheet untouched (max-height not changed)');
body.removeChild(picker.holder);

// A three-dot button with no video renderer never creates a context.
scrimClicks = 0;
// Clear the previous context by advancing beyond the TTL.
{
  const realNow = Date.now;
  Date.now = () => realNow() + 20000;
  sweepFn(); // expires the video A context
  channelMenuBtn.click(); // non-video "More actions": must not set a context
  sheet = makeNewStyleSheet(['Save to playlist', 'Share']);
  sweepFn();
  assert.equal(sheet.wrapper.querySelectorAll('[data-onlyu-queue-action]').length, 0, 'non-video three-dot never enables injection');
  body.removeChild(sheet.holder);
  Date.now = realNow;
}

// A sheet left open keeps its rows, and they still mean the video it was opened for.
menuBtnA.click();
sheet = makeNewStyleSheet(['Save to Watch Later', 'Save to playlist', 'Share']);
sweepFn();
{
  const realNow = Date.now;
  Date.now = () => realNow() + 20000;
  sweepFn();
  ours = sheet.wrapper.querySelectorAll('[data-onlyu-queue-action]');
  assert.equal(ours.length, 2, 'rows stay while the sheet is open');
  messages.length = 0;
  const row = ours[1].querySelector('[role="menuitem"]');
  row.click();
  row.click();
  assert.deepEqual(queueMessages().map((m) => m.video.videoId), ['AAAAAAAAAAA'], 'late tap queues the chosen video, once');
  Date.now = realNow;
}
// A press on a menu with no video forgets the last one, and clears rows from a reused sheet.
menuBtnA.click();
sheet = makeNewStyleSheet(['Save to playlist', 'Share']);
sweepFn();
assert.equal(sheet.wrapper.querySelectorAll('[data-onlyu-queue-action]').length, 2, 'injected for row A');
channelMenuBtn.click();
sweepFn();
assert.equal(sheet.wrapper.querySelectorAll('[data-onlyu-queue-action]').length, 0, 'non-video menu has no queue rows');
// sheet closes via its scrim
sheet.wrapper.parentNode.querySelector('ytw-scrim').click();

// =====================================================================================
// Old-style sheet: three-dot menu on related row B
// =====================================================================================
menuBtnB.click();
let oldSheet = makeOldStyleSheet(['Save to Watch Later', 'Save to playlist']);
sweepFn();
ours = oldSheet.wrapper.querySelectorAll('[data-onlyu-queue-action]');
assert.equal(ours.length, 2, 'both queue actions injected into old-style sheet');
assert.equal(oldSheet.list.children[0].getAttribute('data-onlyu-queue-action'), 'next', 'next is first in old-style sheet');
assert.equal(oldSheet.list.children[1].getAttribute('data-onlyu-queue-action'), 'last', 'last is second in old-style sheet');
assert.equal(oldSheet.list.children.length, 4, 'original old-style rows kept');
assert.equal(oldSheet.list.children[0].tagName, 'YTM-MENU-NAVIGATION-ITEM-RENDERER', 'old-style row markup preserved');
assert.equal(oldSheet.wrapper.style.maxHeight, 'none', 'old-style sheet wrapper expanded too');
assert.equal(oldSheet.list.children[0].querySelector('button.menu-item-button').textContent.trim(), 'Play next in queue', 'old-style label set');
assert.ok(oldSheet.list.children[0].querySelector('button.menu-item-button svg path').getAttribute('d').startsWith('M3 10h11v2'), 'old-style icon replaced');

messages.length = 0;
oldSheet.list.children[1].querySelector('button.menu-item-button').click();
queued = queueMessages();
assert.equal(queued.length, 1, 'old-style queue message posted');
assert.equal(queued[0].action, 'addLast', 'old-style last action');
assert.deepEqual(queued[0].video, {
  videoId: 'BBBBBBBBBBB',
  title: 'Beta Video Title',
  channel: 'Beta Channel',
  duration: 725,
  thumbnailURL: 'https://i.ytimg.com/vi/BBBBBBBBBBB/hqdefault.jpg',
}, 'video metadata extracted from the related row');

// context is cleared again
oldSheet = makeOldStyleSheet(['Save to playlist']);
sweepFn();
assert.equal(oldSheet.wrapper.querySelectorAll('[data-onlyu-queue-action]').length, 0, 'old-style: no injection without fresh context');
body.removeChild(oldSheet.holder);

// =====================================================================================
// Watch page: sticky main player, events, action-bar menu, transport controls
// =====================================================================================
hrefValue = 'https://m.youtube.com/watch?v=WATCHVIDEO1';
body.appendChild(watchContainer);
window.ytInitialPlayerResponse = { videoDetails: { videoId: 'WATCHVIDEO1', title: 'Watching Now', author: 'Watch Channel', lengthSeconds: '213' } };
messages.length = 0;
sweepFn(); // detects the navigation
let navs = messages.filter((m) => m.type === 'navigation');
assert.equal(navs.length, 1, 'navigation message for the watch page');
assert.equal(navs[0].url, 'https://m.youtube.com/watch?v=WATCHVIDEO1', 'watch navigation URL');

let state = api.getState();
assert.equal(state.videoId, 'WATCHVIDEO1', 'getState videoId prefers the watch URL');
assert.equal(state.title, 'Watching Now', 'getState title');
assert.equal(state.channel, 'Watch Channel', 'getState channel');
assert.equal(state.duration, 213, 'getState duration');
assert.equal(state.currentTime, 12, 'getState currentTime');
assert.equal(state.rate, 1, 'getState rate');
assert.equal(state.paused, false, 'getState paused');
assert.equal(state.href, 'https://m.youtube.com/watch?v=WATCHVIDEO1', 'getState href');

// Hash-only changes (YouTube adds #bottom-sheet while a menu is open) are not navigations.
hrefValue = 'https://m.youtube.com/watch?v=WATCHVIDEO1#bottom-sheet';
sweepFn();
assert.equal(messages.filter((m) => m.type === 'navigation').length, 1, 'hash change does not post navigation');
hrefValue = 'https://m.youtube.com/watch?v=WATCHVIDEO1';

// Watch page action-bar menu (new list style with toggleable wrapper).
const toggleWrap = new El('toggleable-list-item-view-model', { className: 'toggleableListItemViewModelHost' });
const toggleItem = new El('yt-list-item-view-model', { className: 'ytListItemViewModelHost', role: 'presentation' });
const tLayout = new El('div', { className: 'ytListItemViewModelLayoutWrapper' });
const tMain = new El('div', { className: 'ytListItemViewModelMainContainer' });
const tIconWrap = new El('div', { className: 'ytListItemViewModelImageContainer' });
tIconWrap.appendChild(makeSvgIcon());
const tBtn = new El('button', { className: 'ytButtonOrAnchorHost ytButtonOrAnchorButton ytListItemViewModelButtonOrAnchor', role: 'menuitem' });
const tTitle = new El('span', { className: 'ytListItemViewModelTitle', role: 'text', text: 'Save' });
tBtn.appendChild(tTitle);
tMain.appendChild(tIconWrap); tMain.appendChild(tBtn); tLayout.appendChild(tMain); toggleItem.appendChild(tLayout); toggleWrap.appendChild(toggleItem);
const barSheet = makeNewStyleSheet([]);
// replace the empty list content with the toggleable row + report row
barSheet.list.appendChild(toggleWrap);
barSheet.list.appendChild(toggleItem.cloneNode(true)); // second row (placeholder, same text)

actionBarMenuBtn.click();
sweepFn();
ours = barSheet.wrapper.querySelectorAll('[data-onlyu-queue-action]');
assert.equal(ours.length, 2, 'queue actions injected into watch action-bar sheet');
assert.equal(ours[0].tagName, 'YT-LIST-ITEM-VIEW-MODEL', 'toggleable template reduced to its plain yt-list-item-view-model');
assert.equal(barSheet.list.children[0], ours[0], 'next action is first child');
assert.equal(barSheet.list.children[1], ours[1], 'last action is second child');
messages.length = 0;
ours[0].querySelector('[role="menuitem"]').click();
queued = queueMessages();
assert.equal(queued.length, 1, 'action-bar queue message posted');
assert.equal(queued[0].action, 'addNext', 'action addNext');
assert.deepEqual(queued[0].video, {
  videoId: 'WATCHVIDEO1',
  title: 'Watching Now',
  channel: 'Watch Channel',
  duration: 213,
  thumbnailURL: 'https://i.ytimg.com/vi/WATCHVIDEO1/hqdefault.jpg',
}, 'action-bar menu resolves the current watch video');

// --- media events on the main video ---
function fireMedia(type, target = mainVideo) {
  for (const fn of [...(docListeners[type] || [])]) fn({ type, target });
}
messages.length = 0;
mainVideo.playbackRate = 1.25;
fireMedia('play');
assert.equal(playerMessages('playing').length, 0, 'a play request is not playback yet');
fireMedia('playing');
let playing = playerMessages('playing');
assert.equal(playing.length, 1, 'playing event posts a playing message');
assert.equal(playing[0].videoId, 'WATCHVIDEO1', 'playing message videoId');
assert.equal(playing[0].title, 'Watching Now', 'playing message title');
assert.equal(playing[0].channel, 'Watch Channel', 'playing message channel');
assert.equal(playing[0].currentTime, 12, 'playing message currentTime');
assert.equal(playing[0].duration, 213, 'playing message duration');
assert.equal(playing[0].rate, 1.25, 'playing message rate');
fireMedia('pause');
assert.equal(playerMessages('paused').length, 1, 'pause event posts a paused message');
fireMedia('ratechange');
assert.equal(playerMessages('ratechange').length, 1, 'ratechange event posts a ratechange message');
fireMedia('ended');
const ended = playerMessages('ended');
assert.equal(ended.length, 1, 'ended event posts an ended message');
assert.equal(ended[0].videoId, 'WATCHVIDEO1', 'ended message carries the videoId');
assert.equal(ended[0].title, 'Watching Now', 'ended message carries the title');

// The address can move on before `ended` arrives: report the video that ended.
hrefValue = 'https://m.youtube.com/watch?v=UPNEXT00001';
messages.length = 0;
fireMedia('ended');
assert.equal(playerMessages('ended')[0].videoId, 'WATCHVIDEO1', 'ended names the player\'s video, not the address');
{
  const getVideoData = watchPlayer.getVideoData;
  watchPlayer.getVideoData = () => ({});
  fireMedia('ended');
  assert.equal(playerMessages('ended')[1].videoId, 'WATCHVIDEO1', 'falls back to the last video seen playing');
  watchPlayer.getVideoData = getVideoData;
}
// Details never mix two videos while the page is switching.
assert.equal(api.getState().videoId, 'UPNEXT00001');
assert.equal(api.getState().title, null, 'old title not used for the new video');
assert.equal(api.getState().duration, null, 'old duration not used for the new video');
hrefValue = 'https://m.youtube.com/watch?v=WATCHVIDEO1';

// timeupdate is throttled (one message per 5 s); a second immediate one is dropped.
fireMedia('timeupdate');
fireMedia('timeupdate');
assert.equal(playerMessages('timeupdate').length, 1, 'timeupdate throttled to one message per 5 s');

// Events from the hover-preview video (non-sticky preview portal) are ignored.
messages.length = 0;
fireMedia('ended', previewVideo);
fireMedia('pause', previewVideo);
assert.equal(playerMessages().length, 0, 'preview player events are ignored');

// =====================================================================================
// SPA navigation and the probe native uses to spot videos that never start
// =====================================================================================
messages.length = 0;
hrefValue = 'https://m.youtube.com/watch?v=NEWVIDEO123';
mainVideo.readyState = 4;
assert.equal(api.probe('NEWVIDEO123'), 'loading', 'player still holds the old video');
let status = 'OK';
watchPlayer.getVideoData = () => ({ video_id: 'NEWVIDEO123', title: 'New Video', author: 'New Channel' });
watchPlayer.getPlayerResponse = () => ({ playabilityStatus: { status }, videoDetails: { videoId: 'NEWVIDEO123', title: 'New Video' } });
mainVideo.currentTime = 0; mainVideo.paused = false; mainVideo.duration = 100;
sweepFn();
assert.equal(messages.filter((m) => m.type === 'navigation').length, 1, 'SPA navigation reported');
await sleep(700); // nav settle (500 ms) -> videoChanged
const changed = playerMessages('videoChanged').find((m) => m.videoId === 'NEWVIDEO123');
assert.equal(changed.title, 'New Video', 'first-load page data does not override the live player');
assert.equal(api.probe('NEWVIDEO123'), 'playing');
mainVideo.paused = true;
assert.equal(api.probe('NEWVIDEO123'), 'ready');
mainVideo.readyState = 0;
assert.equal(api.probe('NEWVIDEO123'), 'loading');
status = 'UNPLAYABLE';
assert.equal(api.probe('NEWVIDEO123'), 'failed');
assert.ok(logMessages().every((m) => !/^error/.test(m)), 'no error logs during the run');

// =====================================================================================
// Passive frames: sub-frames and non-YouTube hosts only announce themselves
// =====================================================================================
{
  const subMessages = [];
  const sandbox = {
    window: null,
    location: { hostname: 'm.youtube.com', href: 'https://m.youtube.com/embed/x', pathname: '/embed/x', search: '', origin: 'https://m.youtube.com' },
    document: { addEventListener() { throw new Error('sub-frame must not register document listeners'); } },
    setTimeout, clearTimeout, setInterval() { return 1; },
    URLSearchParams,
  };
  sandbox.window = sandbox;
  sandbox.top = {}; // not the top frame
  sandbox.webkit = { messageHandlers: { onlyu: { postMessage: (m) => subMessages.push(m) } } };
  vm.runInNewContext(code, sandbox, { filename: 'queue-bridge-subframe.js' });
  assert.equal(subMessages.length, 1, 'sub-frame posts only scriptInstalled');
  assert.equal(subMessages[0].type, 'scriptInstalled', 'sub-frame message type');
  assert.equal(sandbox.__onlyuQueue.passive, true, 'sub-frame marker is passive');
  assert.equal(typeof sandbox.__onlyuQueue.probe, 'undefined', 'sub-frame has no player API');
}
{
  const otherMessages = [];
  const sandbox = {
    window: null,
    location: { hostname: 'accounts.google.com', href: 'https://accounts.google.com/', pathname: '/', search: '', origin: 'https://accounts.google.com' },
    document: { addEventListener() { throw new Error('non-YouTube host must not register document listeners'); } },
    setTimeout, clearTimeout, setInterval() { return 1; },
    URLSearchParams,
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.webkit = { messageHandlers: { onlyu: { postMessage: (m) => otherMessages.push(m) } } };
  vm.runInNewContext(code, sandbox, { filename: 'queue-bridge-otherhost.js' });
  assert.equal(otherMessages.length, 1, 'non-YouTube host posts only scriptInstalled');
  assert.equal(sandbox.__onlyuQueue.passive, true, 'non-YouTube marker is passive');
}

// Up next: what YouTube would play after the current video.
{
  const page = (watchNext) => {
    const player = { closest: () => null, matches: () => false, getVideoData: () => ({ video_id: 'CURRENT0001' }), getWatchNextResponse: () => watchNext };
    const sandbox = {
      window: null,
      location: { hostname: 'm.youtube.com', href: 'https://m.youtube.com/watch?v=CURRENT0001', pathname: '/watch', search: '?v=CURRENT0001', origin: 'https://m.youtube.com' },
      document: { addEventListener() {}, querySelector: () => null, querySelectorAll: (selector) => (selector.includes('#movie_player') ? [player] : []), title: '' },
      setTimeout, clearTimeout, setInterval() { return 1; }, URLSearchParams,
    };
    sandbox.window = sandbox;
    sandbox.top = sandbox;
    sandbox.webkit = { messageHandlers: { onlyu: { postMessage() {} } } };
    vm.runInNewContext(code, sandbox, { filename: 'queue-bridge-upnext.js' });
    return sandbox.__onlyuQueue;
  };
  const response = (shown, id) => ({
    currentVideoEndpoint: { watchEndpoint: { videoId: shown } },
    contents: { singleColumnWatchNextResults: { autoplay: { autoplay: { sets: [
      { autoplayVideo: { watchEndpoint: { videoId: id } } },
    ] } } } },
  });
  assert.equal(page(response('CURRENT0001', 'UPNEXT00001')).upNext(), 'UPNEXT00001', 'up next id');
  assert.equal(page(response('PREVIOUS001', 'CURRENT0001')).upNext(), null, 'stale response ignored');
  assert.equal(page(null).upNext(), null, 'no response');
}

console.log('queue-bridge.js harness: all checks passed');
process.exit(0);
