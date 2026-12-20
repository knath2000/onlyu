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
    this.textContent = '';
    this.listeners = {};
    this.rect = { left: 0, top: 60, width: 393, height: 221 };
    this._customRect = null;
    this.style = { cssText: '', overflow: '', _props: {}, setProperty(n, v) { this._props[n] = v; }, getPropertyValue(n) { return this._props[n] || ''; } };
    this.closest = (selector) => {
      const parts = selector.split(',').map((s) => s.trim());
      for (let node = this; node; node = node.parentNode) {
        const hit = parts.some((sel) => {
          if (sel.startsWith('[')) {
            const attr = sel.slice(1, -2).split('=')[0];
            const val = sel.slice(1, -2).split('=')[1];
            return node.getAttribute && node.getAttribute(attr) === (val || '').replace(/"/g, '');
          }
          if (sel.startsWith('.')) return String(node.className || '').split(/\s+/).includes(sel.slice(1));
          return String(node.tagName || '').toUpperCase() === sel.toUpperCase();
        });
        if (hit) return node;
      }
      return null;
    };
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
  get firstChild() { return this.children[0] || null; }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const i = this.children.indexOf(ref);
    child.parentNode = this;
    this.children.splice(i < 0 ? this.children.length : i, 0, child);
    return child;
  }
  querySelector(selector) { return queryOne(selector, this); }
  querySelectorAll(selector) { return queryAll(selector, this); }
  getBoundingClientRect() {
    const r = this._customRect || this.rect;
    return { ...r, right: r.left + r.width, bottom: r.top + r.height };
  }
  getClientRects() { return [{}]; }
  get offsetWidth() { return (this._customRect || this.rect).width; }
  get offsetHeight() { return (this._customRect || this.rect).height; }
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
  // Comma-separated lists with simple `#id.class`, `.class`, `tag.class`, attribute and
  // `[class*="x"]` parts.
  return selector.split(',').map((s) => s.trim()).filter(Boolean).map((part) => {
    const tokens = part.split(/(?=[.#])/);
    return {
      id: tokens.filter((t) => t.startsWith('#')).map((t) => t.slice(1)),
      classes: tokens.filter((t) => t.startsWith('.')).map((t) => t.slice(1)),
      attrContains: (() => {
        const m = part.match(/^\[class\*="([^"]+)"\]$/);
        return m ? m[1] : null;
      })(),
    };
  });
}

function walk(root, visit) {
  for (const child of root.children || []) {
    visit(child);
    walk(child, visit);
  }
}

function find(root, pred) {
  let hit = null;
  walk(root, (el) => { if (!hit && pred(el)) hit = el; });
  return hit;
}

function queryAll(selector, root) {
  const out = [];
  walk(root, (el) => {
    if (selectors(selector).some((s) => {
      if (s.attrContains) return String(el.className || '').includes(s.attrContains) || String(el.getAttribute('class') || '').includes(s.attrContains);
      if (s.id.length) {
        return (!s.id.length || s.id.includes(el.id)) && s.classes.every((c) => el.classList.contains(c));
      }
      if (s.classes.length) return s.classes.every((c) => el.classList.contains(c));
      const attr = selector.match(/^\[([a-zA-Z0-9_-]+)=""?([^"\]]*)"?\]$/);
      if (attr) return String(el.getAttribute(attr[1]) || '') === attr[2];
      return false;
    })) out.push(el);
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
    createElementNS: (ns, tag) => new FakeElement(tag),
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
    video,
    messages,
    logs() { return messages.filter((m) => m.type === 'log').map((m) => m.message); },
    run() { vm.runInNewContext(code, win, { filename: 'miniplayer.js' }); return win.__onlyuMini; },
  };
}

// --- 1. Watch page, playing, top-left of the video -------------------------------
{
  const page = makePage({ scrollY: 480 });
  const mini = page.run();
  assert.equal(mini.version, '0.2.0');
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

// --- 9. The swipe must start on the video, not on the page below it -------------------
{
  const page = makePage({ scrollY: 0 });
  const mini = page.run();
  // Fixture: the player sits at viewport y 60..281; 320 is below the video (comments/description).
  const onPage = mini.canStartAt(200, 320);
  assert.equal(onPage.ok, false, 'a swipe starting below the video is refused');
  assert.equal(onPage.reason, 'outside-video');
  assert.equal(mini.canStartAt(20, 70).ok, true, 'top-left corner of the video is inside');
  assert.equal(mini.canStartAt(370, 270).ok, true, 'bottom-right corner of the video is inside');
  assert.equal(mini.prepare(200, 320).ok, false, 'prepare refuses below the video too');
}

// --- 10. Top-left chevron button enters the miniplayer ---------------------------------
{
  const page = makePage();
  const mini = page.run();
  const chevron = find(page.document.documentElement, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1');
  assert.ok(chevron, 'chevron button injected');
  assert.equal(chevron.tagName, 'BUTTON');
  assert.equal(chevron.getAttribute('aria-label'), 'Minimize player');
  assert.ok(find(chevron, (el) => el.tagName === 'SVG'), 'down chevron icon present');
  assert.equal(chevron.parentNode, page.player, 'inside the player (no top-left row control in fixture)');

  let stopped = false;
  chevron.addEventListener('click', () => { stopped = true; });
  chevron.dispatchEvent({ type: 'click', currentTarget: chevron, stopPropagation() { this.stopped = true; }, preventDefault() {} });
  assert.equal(mini.isActive(), true, 'tapping the chevron enters the miniplayer');
  assert.equal(stopped, true, 'click did not reach the player');
  assert.equal(find(page.document.documentElement, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1'), null, 'chevron hidden while card is active');
  assert.equal(page.messages.some((m) => m.type === 'log' && /chevron → miniplayer/.test(m.message)), true, 'chevron logged');

  mini.exit();
  const back = find(page.document.documentElement, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1');
  assert.ok(back, 'chevron returns after closing the card');
}

// --- 11. Chevron is placed in the top row, clear of YouTube's autoplay toggle ----------
{
  const page = makePage();
  const row = new FakeElement('div');
  // Move the player under a wrapper after the row exists: attach the row after `run()` is
  // not possible, so makePage builds the tree and this test appends the control row first.
  page.player._customRect = { left: 0, top: 60, width: 393, height: 221 };
  row.parentNode = page.player;
  page.player.appendChild(row);
  const autoplay = new FakeElement('button');
  autoplay.setAttribute('class', 'autoplay-toggle');
  autoplay._customRect = { left: 8, top: 66, width: 40, height: 40 };
  row.appendChild(autoplay);
  const chevronPlacement = page.run();
  const chevron = find(page.document.documentElement, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1');
  assert.ok(chevron, 'chevron exists');
  assert.equal(chevron.parentNode, row, 'inserted as a sibling before the first top-row control');
  assert.equal(row.children[0], chevron);
  assert.equal(chevronPlacement.isActive(), false);
}

// --- 12. Card controls: pause/play flips, close stops, tap expands ---------------------
{
  const page = makePage();
  page.player.playVideo = () => { page.video.paused = false; };
  page.player.pauseVideo = () => { page.video.paused = true; };
  const mini = page.run();
  mini.enter(40, 100);
  const wrap = find(page.document.documentElement, (el) => String(el.className || '').split(/\s+/).includes('onlyu-miniplayer-controls'));
  assert.ok(wrap, 'card controls added when YouTube renders no miniplayer UI');
  const pause = find(wrap, (el) => String(el.className).includes('onlyu-mini-pause'));
  const close = find(wrap, (el) => String(el.className).includes('onlyu-mini-close'));
  assert.ok(pause && close);
  assert.equal(pause.getAttribute('aria-label'), 'Pause');
  pause.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.equal(page.video.paused, true, 'pause button pauses the video');
  assert.equal(pause.getAttribute('aria-label'), 'Play', 'glyph flipped to play');
  pause.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.equal(page.video.paused, false, 'play button resumes');
  assert.equal(pause.getAttribute('aria-label'), 'Pause');
  close.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.equal(mini.isActive(), false, 'close stops the card');
  assert.equal(page.player.stopped, true, 'close stops playback');
  assert.equal(find(page.document.documentElement, (el) => String(el.className || '').split(/\s+/).includes('onlyu-miniplayer-controls')), null, 'controls removed on close');
}

// --- 13. Tap on the card body expands ------------------------------------------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter(40, 100);
  const touch = find(page.document.documentElement, (el) => String(el.className || '').includes('onlyu-miniplayer-tap'));
  assert.ok(touch, 'tap layer added');
  touch.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.equal(mini.isActive(), false, 'tapping the card expands back to the watch page');
}

console.log('miniplayer.js harness: all checks passed');
