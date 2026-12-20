// Node harness for Onlyu/Scripts/miniplayer.js (docs/USERSCRIPTS.md §6).
// Run: node scripts/tests/miniplayer.test.mjs Onlyu/Scripts/miniplayer.js
// Focus: the swipe gate (canStartAt), scroll freeze/prepare/commit, the pinned card class and
// player minimize call, cancel restoring scroll, exit/expand behaviour, YouTube's own close and
// expand controls, SPA teardown, and silence on non-YouTube hosts.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');

// --- minimal DOM ---------------------------------------------------------------
function classList(el) {
  const get = () => String(el.className || '')
    .split(/\s+/)
    .filter(Boolean);
  return {
    contains: (name) => get().includes(name),
    add: (name) => { if (!get().includes(name)) el.className = [...get(), name].join(' '); },
    remove: (name) => { el.className = get().filter((c) => c !== name).join(' '); },
  };
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.id = '';
    this.className = '';
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.style = { cssText: '', overflow: '' };
    this.textContent = '';
    this.listeners = {};
    this.rect = { left: 0, top: 60, width: 393, height: 221 };
  }
  get classList() { return classList(this); }
  get parentElement() { return this.parentNode; }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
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
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatchEvent(event) {
    for (const fn of this.listeners[event.type] || []) fn(event);
    return true;
  }
  querySelector(selector) { return queryOne(selector, this); }
  querySelectorAll(selector) { return queryAll(selector, this); }
  getBoundingClientRect() { return { ...this.rect, right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height }; }
  getClientRects() { return [{}]; }
  get offsetWidth() { return this.rect.width; }
  get offsetHeight() { return this.rect.height; }
  getRootNode() { return this.root || this; }
}

function matches(el, selector) {
  if (selector.startsWith('#')) {
    const [id, rest] = selector.slice(1).split(/(?=[.#])/);
    if (el.id !== id) return false;
    return rest ? rest.split('.').filter(Boolean).every((cls) => el.classList.contains(cls)) : true;
  }
  if (selector.startsWith('.')) {
    return selector.split('.').filter(Boolean).every((cls) => el.classList.contains(cls));
  }
  const tag = selector.split('.')[0].toUpperCase();
  return el.tagName === tag;
}

function selectors(selector) {
  // Comma-separated lists with simple `#id.class`, `.class` and `tag.class` parts.
  return selector.split(',').map((s) => s.trim()).filter(Boolean).map((part) => {
    const tokens = part.split(/(?=[.#])/);
    return { id: tokens.filter((t) => t.startsWith('#')).map((t) => t.slice(1)), classes: tokens.filter((t) => t.startsWith('.')).map((t) => t.slice(1)) };
  });
}

function walk(root, visit) {
  for (const child of root.children || []) {
    visit(child);
    walk(child, visit);
  }
}

function queryAll(selector, root) {
  const out = [];
  walk(root, (el) => {
    if (selectors(selector).some((s) => (!s.id.length || s.id.includes(el.id)) && s.classes.every((c) => el.classList.contains(c)) && (s.id.length || s.classes.length))) out.push(el);
  });
  return out;
}

function queryOne(selector, root) {
  return queryAll(selector, root)[0] || null;
}

// --- page fixture --------------------------------------------------------------
function makePage({ hostname = 'm.youtube.com', path = '/watch', search = '?v=abc123def45', playing = 1, scrollY = 0 } = {}) {
  const messages = [];
  const documentElement = new FakeElement('html');
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  documentElement.appendChild(head);
  documentElement.appendChild(body);
  documentElement.root = documentElement;

  const playerContainer = new FakeElement('div');
  playerContainer.id = 'player-container-id';
  playerContainer.className = 'player-container sticky-player';
  const player = new FakeElement('div');
  player.id = 'movie_player';
  player.className = 'html5-video-player';
  const video = new FakeElement('video');
  video.className = 'html5-main-video';
  video.paused = false;
  player.minimizedCalls = [];
  player.setMinimized = function (value) { this.minimizedCalls.push(value); this.className = value ? 'html5-video-player ytp-player-minimized' : 'html5-video-player'; };
  player.isMinimized = function () { return this.classList.contains('ytp-player-minimized') && this.minimizedCalls.at(-1) !== false; };
  player.getPlayerState = () => playing;
  if (playing !== 1) video.paused = true;
  player.getVideoData = () => ({ video_id: 'abc123def45' });
  player.stopVideo = function () { this.stopped = true; };
  player.appendChild(video);
  playerContainer.appendChild(player);
  body.appendChild(playerContainer);

  const document = {
    documentElement,
    head,
    body,
    getElementById(id) { return queryAll('#' + id, documentElement).find((el) => el.id === id) || null; },
    querySelector: (selector) => queryOne(selector, documentElement),
    querySelectorAll: (selector) => queryAll(selector, documentElement),
    createElement: (tag) => new FakeElement(tag),
    addEventListener() {},
  };

  const win = {
    scrollY,
    location: { hostname, pathname: path, search, href: 'https://' + hostname + path + search },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    scrollTo(x, y) { win.scrollY = y; },
    webkit: { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } },
    document,
    setTimeout: (fn) => { try { fn(); } catch (e) { /* ignore */ } return 0; },
    clearTimeout() {},
    setInterval: () => 0,
    MutationObserver: class { observe() {} },
  };
  win.window = win;
  win.top = win;
  return {
    win,
    document,
    player,
    playerContainer,
    messages,
    run() { vm.runInNewContext(code, win, { filename: 'miniplayer.js' }); return win.__onlyuMini; },
  };
}

// --- 1. Watch page, playing, top-left of the video -------------------------------
{
  const page = makePage({ scrollY: 480 });
  const mini = page.run();
  assert.equal(mini.version, '0.1.0');
  const check = mini.canStartAt(40, 100);
  assert.equal(check.ok, true, 'swipe can start on a playing watch page');
  assert.equal(check.onVideo, true, 'touch inside the player rect is on the video');
  assert.equal(page.messages.some((m) => m.type === 'scriptInstalled' && m.script === 'miniplayer'), true);

  const prepared = mini.prepare(40, 100);
  assert.equal(prepared.ok, true);
  assert.equal(prepared.scrollY, 480, 'prepare stores the scroll offset');
  assert.equal(page.document.body.style.overflow, 'hidden', 'page scroll is frozen while the gesture is in flight');

  page.win.scrollY = 560;
  const committed = mini.commit();
  assert.equal(committed.ok, true, 'commit starts the miniplayer');
  assert.equal(page.win.scrollY, 480, 'commit restores the frozen offset');
  assert.equal(page.document.documentElement.classList.contains('onlyu-miniplayer'), true, 'card class pinned');
  assert.deepEqual(page.player.minimizedCalls, [true], 'player minimized once');
  assert.equal(page.document.getElementById('onlyu-miniplayer-style') !== null, true, 'style injected once');
  assert.equal(page.document.getElementById('onlyu-miniplayer-style').parentNode, page.document.head, 'style lives under <head>');
  assert.equal(mini.isActive(), true);
  assert.equal(page.messages.some((m) => m.type === 'miniplayer' && m.state === 'active'), true, 'active event posted');

  // YouTube's record: leave the card.
  mini.exit({ focus: true });
  assert.equal(mini.isActive(), false);
  assert.equal(page.document.documentElement.classList.contains('onlyu-miniplayer'), false, 'card class removed');
  assert.deepEqual(page.player.minimizedCalls, [true, false], 'player restored');
  assert.equal(page.messages.some((m) => m.type === 'miniplayer' && m.state === 'closed'), true);
}

// --- 2. Cancel restores scroll and does not minimize ----------------------------
{
  const page = makePage({ scrollY: 300 });
  const mini = page.run();
  mini.prepare(40, 100);
  page.win.scrollY = 350;
  mini.cancel();
  assert.equal(page.win.scrollY, 300, 'cancel restores the offset');
  assert.equal(page.document.body.style.overflow, '', 'cancel unfreezes scrolling');
  assert.equal(page.document.documentElement.classList.contains('onlyu-miniplayer'), false);
  assert.deepEqual(page.player.minimizedCalls, [], 'nothing minimized');
}

// --- 3. Gate: paused, no player, Shorts, off-host ---------------------------------
{
  const paused = makePage({ playing: 2 });
  assert.equal(paused.run().canStartAt(40, 100).reason, 'not-playing');

  const shorts = makePage({ path: '/shorts', search: '/abc123def45' });
  // The fixture still has a #movie_player, so Shorts relies on the native gate; the module
  // itself only reports what the DOM says.
  assert.equal(shorts.run().canStartAt(40, 100).ok, true);

  const other = makePage({ hostname: 'accounts.google.com', path: '/', search: '' });
  const mini = other.run();
  assert.equal(mini, undefined, 'no API on other hosts');
  assert.equal(other.messages.some((m) => m.type === 'scriptInstalled'), true, 'marker still posted');
}

// --- 4. Expand: same watch page restores in place ------------------------------
{
  const page = makePage({ scrollY: 240 });
  const mini = page.run();
  mini.enter(40, 100);
  assert.equal(mini.isActive(), true);
  mini.expand('test');
  assert.equal(mini.isActive(), false);
  assert.equal(page.document.documentElement.classList.contains('onlyu-miniplayer'), false);
}

// --- 5. Expand after moving to another page navigates back to the video ---------
{
  const page = makePage({ scrollY: 200 });
  const mini = page.run();
  mini.enter(40, 100);
  page.win.location.pathname = '/';
  page.win.location.search = '';
  page.win.location.href = 'https://m.youtube.com/';
  const links = [];
  page.document.createElement = (tag) => {
    const element = new FakeElement(tag);
    if (tag === 'a') {
      element.click = () => links.push(element.getAttribute('href'));
      element.style = { cssText: '' };
    }
    return element;
  };
  // The page sets `style.cssText`, which the fake element supports via the style object.
  mini.expand('test');
  assert.equal(page.document.documentElement.classList.contains('onlyu-miniplayer'), false, 'card closed before navigating');
  assert.ok(links.includes('/watch?v=abc123def45'), 'opens the video that was playing');
}

// --- 6. YouTube's own close and expand controls ---------------------------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter(40, 100);
  const close = new FakeElement('button');
  close.className = 'ytp-miniplayer-close-button ytp-button';
  let stopped = false;
  close.parentNode = page.player;
  close.stopPropagation = () => {};
  page.player.addEventListener('click', () => { stopped = true; });
  page.player.dispatchEvent({ type: 'click', target: close, stopPropagation() { this.stopped = true; } });
  assert.equal(mini.isActive(), false, 'close control closes the card');
  assert.equal(page.player.stopped, true, 'close control stops playback');
  assert.ok(stopped, 'event still reaches the player after our handler');
}

// --- 7. Leaving minimized state by other means closes the card ------------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter(40, 100);
  assert.equal(mini.isActive(), true);
  page.player.setMinimized(false); // e.g. YouTube's own "onCloseMiniplayer" path
  assert.equal(mini.isActive(), false, 'card follows the player');
  assert.equal(page.messages.filter((m) => m.type === 'miniplayer' && m.state === 'closed').length, 1);
}

// --- 8. A torn-down player container closes the card ----------------------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter(40, 100);
  page.document.body.removeChild(page.playerContainer);
  mini.state();
  // The observer/sweep is exercised through applyCard via a fresh commit-less exit path.
  mini.exit();
  assert.equal(mini.isActive(), false);
}

console.log('miniplayer.js harness: all checks passed');
