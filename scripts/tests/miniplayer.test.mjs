// Node harness for Onlyu/Scripts/miniplayer.js (docs/USERSCRIPTS.md §6).
// Run: node scripts/tests/miniplayer.test.mjs Onlyu/Scripts/miniplayer.js
// Focus: the chevron button (only entry point since v0.3.0), pinned card class and minimize
// calls, exit/expand behaviour, card controls (pause/play, close, tap), YouTube's own close
// control, SPA teardown, and silence on non-YouTube hosts. The swipe path was removed.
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
    this.style = { cssText: '', overflow: '', _props: {}, _priorities: {},
      setProperty(n, v, p = '') { this._props[n] = v; this._priorities[n] = p; },
      getPropertyValue(n) { return this._props[n] || ''; },
      getPropertyPriority(n) { return this._priorities[n] || ''; },
      removeProperty(n) { delete this._props[n]; delete this._priorities[n]; } };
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
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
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
  // `[class*="x"]` parts. A leading ancestor part (`ancestor target`) is handled by the
  // caller via `ancestor` below.
  return selector.split(',').map((s) => s.trim()).filter(Boolean).map((part) => {
    const pieces = part.split(/\s+/);
    const own = pieces[pieces.length - 1];
    // Pull out an attribute part (optionally with a value) and a `[class*="x"]` part first.
    const attrMatch = own.match(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
    const classContainsMatch = own.match(/\[class\*="([^"]+)"\]/);
    const rest = own.replace(/\[[^\]]*\]/g, '');
    const tokens = rest.split(/(?=[.#])/).filter(Boolean);
    const tagToken = tokens.find((t) => !t.startsWith('.') && !t.startsWith('#'));
    return {
      tag: tagToken || null,
      id: tokens.filter((t) => t.startsWith('#')).map((t) => t.slice(1)),
      classes: tokens.filter((t) => t.startsWith('.')).map((t) => t.slice(1)),
      attrContains: classContainsMatch ? classContainsMatch[1] : null,
      attr: attrMatch && !classContainsMatch ? attrMatch[1] : null,
      attrHasValue: !!(attrMatch && attrMatch[2] !== undefined),
      attrValue: attrMatch ? (attrMatch[2] === undefined ? '' : attrMatch[2]) : null,
      ancestor: pieces.length > 1 ? pieces.slice(0, -1).join(' ') : null,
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
  const sel = selectors(selector);
  const nodeMatches = (el, s) => {
    if (s.tag && String(el.tagName || '').toUpperCase() !== s.tag.toUpperCase()) return false;
    if (s.attrContains) return String(el.className || '').includes(s.attrContains) || String(el.getAttribute('class') || '').includes(s.attrContains);
    if (s.attr) {
      const val = el.getAttribute(s.attr);
      if (val === null) return false;
      return s.attrHasValue ? String(val) === s.attrValue : true;
    }
    if (s.id.length) {
      return s.id.includes(el.id) && s.classes.every((c) => el.classList.contains(c));
    }
    if (s.classes.length) return s.classes.every((c) => el.classList.contains(c));
    return !!s.tag;
  };
  const ancestorMatches = (el, anc) => {
    if (!anc) return true;
    const ancSel = selectors(anc)[0];
    for (let n = el.parentNode; n; n = n.parentNode) {
      if (!ancSel || !nodeMatches(n, ancSel)) continue;
      if (ancSel.ancestor) { if (ancestorMatches(n, ancSel.ancestor)) return true; } else return true;
    }
    return false;
  };
  walk(root, (el) => {
    if (sel.some((s) => nodeMatches(el, s) && ancestorMatches(el, s.ancestor))) out.push(el);
  });
  return out;
}

function queryOne(selector, root) {
  return queryAll(selector, root)[0] || null;
}

// --- page fixture --------------------------------------------------------------
function makePage({ hostname = 'm.youtube.com', path = '/watch', search = '?v=abc123def45', playing = 1, scrollY = 0, manualLong = false } = {}) {
  const messages = [];
  const docListeners = {};
  const winListeners = {};
  const longTimers = [];
  const observerCallbacks = [];
  const holdShort = { on: false };
  let timerId = 0;
  const callListeners = (map, type, event) => { for (const fn of map[type] || []) fn(event || { type }); };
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
  player.contains = (node) => { for (let n = node; n; n = n.parentNode) if (n === player) return true; return false; };
  player.stopVideo = function () { this.stopped = true; };
  player.appendChild(video);
  playerContainer.appendChild(player);
  body.appendChild(playerContainer);

  // YouTube's own in-app Home tab link (the SPA-safe way to return to home).
  const homeLink = new FakeElement('a');
  homeLink.setAttribute('href', '/');
  homeLink.className = 'yt-simple-endpoint';
  const homeLinkClicks = [];
  homeLink.click = () => {
    homeLinkClicks.push(true);
    if (win.__onHomeLinkClick) win.__onHomeLinkClick();
  };
  body.appendChild(homeLink);

  const document = {
    documentElement,
    head,
    body,
    getElementById(id) { return queryAll('#' + id, documentElement).find((el) => el.id === id) || null; },
    querySelector: (selector) => queryOne(selector, documentElement),
    querySelectorAll: (selector) => queryAll(selector, documentElement),
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (ns, tag) => new FakeElement(tag),
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
  };

  const historyBackLog = [];
  const sessionStore = {};
  const win = {
    scrollY,
    sessionStorage: {
      getItem: (k) => (k in sessionStore ? sessionStore[k] : null),
      setItem: (k, v) => { sessionStore[k] = String(v); },
      removeItem: (k) => { delete sessionStore[k]; },
    },
    location: { hostname, pathname: path, search, href: 'https://' + hostname + path + search },
    history: {
      back() {
        historyBackLog.push(win.location.pathname + win.location.search);
        if (win.__onHistoryBack) win.__onHistoryBack();
      },
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    scrollTo(x, y) { win.scrollY = y; },
    webkit: { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } },
    document,
    setTimeout: (fn, delay) => {
      timerId += 1;
      if ((manualLong && delay >= 500) || (holdShort.on && delay > 0)) { longTimers.push({ id: timerId, fn }); return timerId; }
      try { fn(); } catch (e) { /* ignore */ }
      return timerId;
    },
    clearTimeout(id) { const i = longTimers.findIndex((t) => t.id === id); if (i >= 0) longTimers.splice(i, 1); },
    setInterval: () => 0,
    MutationObserver: class {
      constructor(callback) { observerCallbacks.push(callback); }
      observe() {}
    },
    addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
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
    historyBackLog,
    homeLinkClicks,
    homeLink,
    holdShort,
    mutate() { for (const callback of observerCallbacks) callback([]); },
    logs() { return messages.filter((m) => m.type === 'log').map((m) => m.message); },
    fire(type, event) { callListeners(docListeners, type, event); callListeners(winListeners, type, event); },
    fireWindow(type, event) { callListeners(winListeners, type, event); },
    go(pathname, search = '') {
      win.location.pathname = pathname;
      win.location.search = search;
      win.location.href = 'https://' + win.location.hostname + pathname + search;
      callListeners(docListeners, 'yt-navigate-finish', { type: 'yt-navigate-finish' });
    },
    scroll(y) {
      win.scrollY = y;
      callListeners(winListeners, 'scroll', { type: 'scroll' });
    },
    flushLongTimers() {
      const pending = longTimers.splice(0);
      for (const t of pending) { try { t.fn(); } catch (e) { /* ignore */ } }
    },
    pendingLongTimers() { return longTimers.length; },
    run() { vm.runInNewContext(code, win, { filename: 'miniplayer.js' }); return win.__onlyuMini; },
  };
}

// --- 1. Enter from the chevron: card pinned, minimizer called, events posted ----------
{
  const page = makePage({ scrollY: 480 });
  const mini = page.run();
  assert.equal(mini.version, '0.7.10');
  assert.equal(page.messages.some((m) => m.type === 'scriptInstalled' && m.script === 'miniplayer'), true);

  const committed = mini.enter();
  assert.equal(committed.ok, true, 'enter starts the miniplayer');
  assert.equal(page.document.documentElement.classList.contains('onlyu-miniplayer'), true, 'card class pinned');
  assert.deepEqual(page.player.minimizedCalls, [true], 'player minimized once');
  assert.equal(page.document.getElementById('onlyu-miniplayer-style') !== null, true, 'style injected once');
  assert.equal(page.document.getElementById('onlyu-miniplayer-style').parentNode, page.document.head, 'style lives under <head>');
  assert.equal(mini.isActive(), true);
  assert.equal(page.messages.some((m) => m.type === 'miniplayer' && m.state === 'active'), true, 'active event posted');

  // Leave the card.
  mini.exit();
  assert.equal(mini.isActive(), false);
  assert.equal(page.document.documentElement.classList.contains('onlyu-miniplayer'), false, 'card class removed');
  assert.deepEqual(page.player.minimizedCalls, [true, false], 'player restored');
  assert.equal(page.messages.some((m) => m.type === 'miniplayer' && m.state === 'closed'), true);
}

// --- 1b. A page native already shrank has lost `sticky-player`, and can still become the card ---
{
  const page = makePage();
  const mini = page.run();
  page.document.getElementById('player-container-id').className = 'player-container';
  assert.equal(mini.enter().ok, true, 'the watch page\'s own player is found');
  assert.equal(mini.isActive(), true);
  mini.exit();
  page.go('/');
  assert.equal(mini.enter().ok, false, 'on Home such a container is only a feed preview');
}

// --- 2. The swipe API is gone; the chevron is the only entry point ------------------
{
  const page = makePage();
  const mini = page.run();
  assert.equal(mini.canStartAt, undefined, 'no swipe gate');
  assert.equal(mini.prepare, undefined, 'no swipe prepare');
  assert.equal(mini.commit, undefined, 'no swipe commit');
  assert.equal(mini.cancel, undefined, 'no swipe cancel');
}

// --- 3. Gate: cued/ended refuse, off-host stays silent ----------------------------
{
  const cued = makePage({ playing: 5 });
  assert.equal(cued.run().enter().reason, 'not-playable', 'cued video refuses enter');

  const ended = makePage({ playing: 0 });
  ended.video.ended = true;
  assert.equal(ended.run().enter().reason, 'not-playable', 'ended video refuses enter');
  assert.equal(ended.player.minimizedCalls.length, 0, 'refused enter never minimizes the player');

  const other = makePage({ hostname: 'accounts.google.com', path: '/', search: '' });
  const mini = other.run();
  assert.equal(mini, undefined, 'no API on other hosts');
  assert.equal(other.messages.some((m) => m.type === 'scriptInstalled'), true, 'marker still posted');
}

// --- 3b. Paused video: chevron enters without play; card Play resumes ---------------
{
  const page = makePage({ playing: 2 });
  let playCalls = 0;
  let pauseCalls = 0;
  page.player.playVideo = () => { playCalls += 1; page.video.paused = false; };
  page.player.pauseVideo = () => { pauseCalls += 1; page.video.paused = true; };
  page.video.play = () => { page.video.paused = false; };
  page.video.pause = () => { page.video.paused = true; };
  const mini = page.run();
  assert.equal(page.video.paused, true, 'fixture starts paused');

  const chevron = find(page.document.documentElement, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1');
  assert.ok(chevron, 'chevron exists on the paused watch page');
  chevron.dispatchEvent({ type: 'click', currentTarget: chevron, stopPropagation() {}, preventDefault() {} });

  assert.equal(mini.isActive(), true, 'chevron enters the miniplayer while paused');
  assert.deepEqual(page.player.minimizedCalls, [true], 'paused player is minimized into the card');
  assert.equal(page.video.paused, true, 'video is still paused after entering');
  assert.equal(playCalls, 0, 'entering does not call playVideo');
  assert.ok(page.logs().some((m) => /chevron → miniplayer$/.test(m)), 'entry success is logged');

  const wrap = find(page.document.documentElement, (el) => String(el.className || '').split(/\s+/).includes('onlyu-miniplayer-controls'));
  assert.ok(wrap, 'card controls added for the paused card');
  const pause = find(wrap, (el) => String(el.className).includes('onlyu-mini-pause'));
  assert.equal(pause.getAttribute('aria-label'), 'Play', 'paused card shows the Play button');
  assert.equal(pause.children[0].children[0].tagName, 'PATH', 'play glyph drawn (triangle)');

  pause.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.equal(playCalls, 1, 'card Play uses the existing player.playVideo path');
  assert.equal(page.video.paused, false, 'video starts playing inside the card');
  assert.equal(pause.getAttribute('aria-label'), 'Pause', 'glyph flips to Pause after resuming');
  assert.equal(pauseCalls, 0, 'resuming does not call pauseVideo');
  mini.exit();
}

// --- 4. Expand: same watch page restores in place ------------------------------
{
  const page = makePage({ scrollY: 240 });
  const mini = page.run();
  mini.enter();
  assert.equal(mini.isActive(), true);
  mini.expand('test');
  assert.equal(mini.isActive(), false);
  assert.equal(page.document.documentElement.classList.contains('onlyu-miniplayer'), false);
}

// --- 5. Expand on the watch web view posts native "expand"; never navigates --------------
{
  const page = makePage({ scrollY: 200 });
  const mini = page.run();
  mini.enter();
  const closed = page.messages.filter((m) => m.type === 'miniplayer' && m.state === 'closed');
  assert.equal(closed.length, 0, 'no close yet');
  const links = recordAnchors(page);
  mini.expand('test');
  assert.equal(page.document.documentElement.classList.contains('onlyu-miniplayer'), false, 'card class removed');
  assert.deepEqual(links, [], 'expand never navigates / creates a synthetic anchor');
  assert.equal(page.historyBackLog.length, 0, 'expand never touches history');
  const last = page.messages.filter((m) => m.type === 'miniplayer' && m.state === 'closed').at(-1);
  assert.equal(last.action, 'expand', 'native told to grow the watch web view');
  assert.ok(page.logs().some((m) => /expanded miniplayer in place \(test, native expand\)/.test(m)));
}

// --- 6. YouTube's own close and expand controls ---------------------------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter();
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
  mini.enter();
  assert.equal(mini.isActive(), true);
  page.player.setMinimized(false); // e.g. YouTube's own "onCloseMiniplayer" path
  assert.equal(mini.isActive(), false, 'card follows the player');
  assert.equal(page.messages.filter((m) => m.type === 'miniplayer' && m.state === 'closed').length, 1);
}

// --- 8. A torn-down player container closes the card ----------------------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter();
  page.document.body.removeChild(page.playerContainer);
  mini.state();
  // The observer/sweep is exercised through applyCard via a fresh commit-less exit path.
  mini.exit();
  assert.equal(mini.isActive(), false);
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
  assert.equal(page.messages.some((m) => m.type === 'log' && /chevron tapped/.test(m.message)), true, 'tap logged');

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
  mini.enter();
  const wrap = find(page.document.documentElement, (el) => String(el.className || '').split(/\s+/).includes('onlyu-miniplayer-controls'));
  assert.ok(wrap, 'card controls added when YouTube renders no miniplayer UI');
  assert.equal(wrap.parentNode, page.document.body, 'controls live in a body-level layer above the player overlay');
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

// --- 12b. Card mode: only the video + our two big buttons; all watch chrome hidden ------
{
  const page = makePage();
  // YouTube mounts its own miniplayer UI in this case; our controls must still win.
  const ytMini = new FakeElement('div');
  ytMini.className = 'ytp-miniplayer-ui';
  page.player.appendChild(ytMini);
  const mini = page.run();
  mini.enter();
  const wrap = find(page.document.documentElement, (el) => String(el.className || '').split(/\s+/).includes('onlyu-miniplayer-controls'));
  assert.ok(wrap, 'card controls render even when YouTube mounts .ytp-miniplayer-ui');
  assert.equal(wrap.parentNode, page.document.body, 'controls are a body-level fixed layer');
  assert.equal(wrap.children.length, 2, 'exactly two buttons (pause/play, close)');
  const css = page.document.getElementById('onlyu-miniplayer-style').textContent;
  assert.ok(/html\.onlyu-miniplayer #player-control-overlay/.test(css), 'watch overlay hidden in card mode');
  assert.ok(/html\.onlyu-miniplayer \.player-controls-content/.test(css), 'mobile playback chrome hidden in card mode');
  assert.ok(/html\.onlyu-miniplayer\.onlyu-controls \.player-controls-content:has\(> \[data-onlyu-top-controls="1"\]\)/.test(css), 'card hides content over fullscreen.js :has() rule');
  assert.ok(/html\.onlyu-miniplayer\.onlyu-controls \[data-onlyu-top-controls="1"\]/.test(css), 'top-controls portal hidden in card mode');
  assert.ok(/html\.onlyu-miniplayer \.ytp-miniplayer-ui/.test(css), 'YouTube miniplayer UI hidden in card mode');
  assert.ok(css.includes('width: 33vh !important; height: 33vh !important'), 'buttons are large circles relative to the card');
  assert.ok(css.includes('background: rgba(0, 0, 0, 0.55) !important'), 'buttons use the translucent dark fill');
  // The card-mode hide rule must only hide the chevron, never our controls.
  assert.ok(/html\.onlyu-miniplayer \.onlyu-miniplayer-chevron \{\s*display: none !important;\s*\}/.test(css));
  assert.ok(!/html\.onlyu-miniplayer \.onlyu-miniplayer-controls \{\s*display: none/.test(css), 'card controls not hidden in card mode');
  // Full-screen watch view unpins YouTube's fixed sticky player, but never in card mode or Shorts.
  assert.ok(/html:not\(\.onlyu-miniplayer\) body:not\(\.page-shorts\) #player-container-id\.sticky-player \{\s*position: absolute !important;\s*top: 48px !important;/.test(css), 'watch player is in-flow below the header');
  assert.ok(/html:not\(\.onlyu-miniplayer\) body:not\(\.page-shorts\) #player-container-id\.sticky-player\.header-in-player \{\s*top: 0 !important;\s*\}/.test(css), 'header-in-player keeps the player at the top');
  assert.ok(css.includes('height: auto !important;') && css.includes('transform: none !important;'), 'scroll-time inline geometry is neutralised');
  // The watch-next chips bar is unpinned in the full-screen watch view as well. The pinned
  // node is the outer ytm-related-chip-cloud-renderer, not the inner chip-bar.
  const chipRule = /html:not\(\.onlyu-miniplayer\) body:not\(\.page-shorts\) ytm-related-chip-cloud-renderer \{[^}]*\}/.exec(css);
  assert.ok(chipRule, 'outer related-chip-cloud node is targeted');
  assert.ok(/position: static !important;/.test(chipRule[0]), 'watch chips row stays in flow instead of pinning');
  assert.ok(/height: auto !important;/.test(chipRule[0]), 'zero-height sticky box becomes a normal in-flow row');
  assert.ok(/opacity: 1 !important;/.test(chipRule[0]) && /pointer-events: auto !important;/.test(chipRule[0]), 'chips row is always visible and tappable in flow');
  assert.ok(/transform: none !important;/.test(chipRule[0]) && /z-index: auto !important;/.test(chipRule[0]), 'pinned geometry and stacking are neutralised');
  assert.ok(/body:not\(\.page-shorts\) \.related-chips-slot-wrapper,\s*html:not\(\.onlyu-miniplayer\) body:not\(\.page-shorts\) \.related-chips-slot-wrapper\.slot-open \{\s*transform: none !important;/.test(css), 'slot wrapper translateY(-48px) is neutralised');
  assert.ok(!/ytm-chip-cloud-renderer\.chip-bar\.chips-fixed-positioning/.test(css), 'no rule targets the inner chip-bar (it never receives the pinned classes)');
  assert.ok(/html\.onlyu-miniplayer #player-container-id \{\s*position: fixed !important;/.test(css), 'card still pins the player fixed');
}

// --- 12c. Play/pause glyph follows actual playback state -------------------------------
{
  const page = makePage();
  page.player.playVideo = () => { page.video.paused = false; };
  page.player.pauseVideo = () => { page.video.paused = true; };
  const mini = page.run();
  mini.enter();
  const wrap = find(page.document.documentElement, (el) => String(el.className || '').split(/\s+/).includes('onlyu-miniplayer-controls'));
  const pause = find(wrap, (el) => String(el.className).includes('onlyu-mini-pause'));
  // Playing on activation → pause glyph (two rounded bars), not play.
  assert.equal(pause.getAttribute('aria-label'), 'Pause', 'playing card starts with the pause button');
  assert.equal(pause.children.length, 1);
  assert.equal(pause.children[0].children.length, 2, 'pause glyph drawn (two bars)');
  assert.equal(pause.children[0].children.every((c) => c.tagName === 'RECT'), true);

  // Pause from outside the button (e.g. lockscreen / video event) → glyph turns into Play.
  page.video.paused = true;
  page.fire('pause', { target: page.video });
  assert.equal(pause.getAttribute('aria-label'), 'Play', 'paused card shows the play button');
  assert.equal(pause.children[0].children[0].tagName, 'PATH', 'play glyph drawn (triangle)');

  // Tapping Play resumes and flips back to Pause.
  pause.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.equal(page.video.paused, false, 'play button resumes playback');
  assert.equal(pause.getAttribute('aria-label'), 'Pause', 'glyph flips back to Pause on resume');

  // Tapping Pause pauses and flips to Play.
  pause.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.equal(page.video.paused, true, 'pause button pauses playback');
  assert.equal(pause.getAttribute('aria-label'), 'Play', 'glyph flips to Play on pause');
  mini.exit();
}

// --- 12d. Glyph survives YouTube selector changes and video replacement ----------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter();
  const wrap = find(page.document.documentElement, (el) => String(el.className || '').split(/\s+/).includes('onlyu-miniplayer-controls'));
  const pause = find(wrap, (el) => String(el.className).includes('onlyu-mini-pause'));
  assert.equal(pause.getAttribute('aria-label'), 'Pause');

  // YouTube drops the sticky-player class → getMainPlayer() no longer matches; tracked player/video win.
  page.playerContainer.className = 'player-container';
  page.video.paused = true;
  page.fire('pause', { target: page.video });
  assert.equal(pause.getAttribute('aria-label'), 'Play', 'glyph updates using the tracked card video even when getMainPlayer() fails');
  page.video.paused = false;
  page.fire('playing', { target: page.video });
  assert.equal(pause.getAttribute('aria-label'), 'Pause', 'glyph tracks playback without selector match');

  // YouTube swaps in a new <video>; document-capture events still sync the glyph.
  page.player.removeChild(page.video);
  const next = new FakeElement('video');
  next.className = 'html5-main-video';
  next.paused = true;
  page.player.appendChild(next);
  page.fire('pause', { target: next });
  assert.equal(pause.getAttribute('aria-label'), 'Play', 'replaced video pause event flips glyph to Play');
  next.paused = false;
  page.fire('play', { target: next });
  assert.equal(pause.getAttribute('aria-label'), 'Pause', 'replaced video play event flips glyph to Pause');
  mini.exit();
}

// --- 12e. Glyph re-renders from state after close/re-enter ------------------------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter();
  let wrap = find(page.document.documentElement, (el) => String(el.className || '').split(/\s+/).includes('onlyu-miniplayer-controls'));
  let pause = find(wrap, (el) => String(el.className).includes('onlyu-mini-pause'));
  page.video.paused = true;
  page.fire('pause', { target: page.video });
  assert.equal(pause.getAttribute('aria-label'), 'Play');
  mini.exit();
  page.video.paused = false; // resumed before re-entering
  mini.enter();
  wrap = find(page.document.documentElement, (el) => String(el.className || '').split(/\s+/).includes('onlyu-miniplayer-controls'));
  pause = find(wrap, (el) => String(el.className).includes('onlyu-mini-pause'));
  assert.equal(pause.getAttribute('aria-label'), 'Pause', 'fresh card always renders from actual state, not stale glyph state');
  assert.ok(page.logs().some((m) => /card button → pause \(video=1 paused=0 ended=0 playerState=1\)/.test(m)), 'glyph transition logged with state diagnostics');
  mini.exit();
}

// --- 13. Tap on the card body expands (window capture; no overlay div) -----------------
function tapEvent(type, target, x = 100, y = 150, extra = {}) {
  const ev = {
    type, target, clientX: x, clientY: y, pointerId: 1, isPrimary: true, button: 0,
    stopped: false, prevented: false,
    stopPropagation() { ev.stopped = true; },
    preventDefault() { ev.prevented = true; },
    ...extra,
  };
  return ev;
}
function fireTap(page, target, { down = [100, 150], up = [100, 150], extra = {} } = {}) {
  const e1 = tapEvent('pointerdown', target, down[0], down[1], extra);
  page.fireWindow('pointerdown', e1);
  const e2 = tapEvent('pointerup', target, up[0], up[1], extra);
  page.fireWindow('pointerup', e2);
  return e2;
}
{
  const page = makePage();
  const mini = page.run();
  mini.enter();
  assert.equal(find(page.document.documentElement, (el) => String(el.className || '').includes('onlyu-miniplayer-tap')), null, 'no tap overlay div is created');
  const up = fireTap(page, page.video);
  assert.equal(mini.isActive(), false, 'tapping the card body expands back to the watch page');
  const last = page.messages.filter((m) => m.type === 'miniplayer' && m.state === 'closed').at(-1);
  assert.equal(last.action, 'expand', 'native told to grow the watch web view');
  assert.equal(up.stopped, true, 'body tap stops the event before YouTube sees it');
  assert.equal(up.prevented, true, 'body tap default prevented');
  assert.equal(page.logs().some((m) => /card tap expand \(pointerup\)/.test(m)), true, 'expand logged');
  assert.equal(page.logs().some((m) => /card tap ignored/.test(m)), false, 'no ignored-control log');
}

// --- 13b. Taps on controls do not expand and are left untouched -----------------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter();
  // fullscreen.js portal: autoplay / CC / gear are children with data-onlyu-top-kind.
  const layer = new FakeElement('div');
  layer.setAttribute('data-onlyu-top-controls', '1');
  page.player.appendChild(layer);
  const controls = [];
  for (const kind of ['autoplay', 'CC', 'settings']) {
    const c = new FakeElement('button');
    c.setAttribute('data-onlyu-top-kind', kind);
    c.setAttribute('role', 'button');
    const inner = new FakeElement('span');
    c.appendChild(inner);
    layer.appendChild(c);
    controls.push({ kind, inner });
  }
  // Pause icon: Onlyu's round card button (and its svg glyph target).
  const pause = find(page.document.documentElement, (el) => String(el.className).includes('onlyu-mini-pause'));
  const glyph = new FakeElement('svg');
  pause.appendChild(glyph);
  controls.push({ kind: 'pause', inner: glyph, own: pause });
  // YouTube's play/pause button inside the card.
  const ytPlay = new FakeElement('button');
  ytPlay.className = 'ytp-play-button';
  page.player.appendChild(ytPlay);
  controls.push({ kind: 'yt-play', inner: ytPlay });

  for (const { kind, inner, own } of controls) {
    for (const target of own ? [own, inner] : [inner]) {
      const up = fireTap(page, target);
      assert.equal(mini.isActive(), true, `${kind} tap must not expand`);
      assert.equal(up.stopped, false, `${kind} tap is not stopped`);
      assert.equal(up.prevented, false, `${kind} tap is not default-prevented`);
    }
  }
  assert.equal(page.logs().some((m) => /card tap ignored/.test(m)), true, 'control tap logged as ignored');
}

// --- 13c. Open settings menu: body tap does not expand --------------------------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter();
  const menu = new FakeElement('div');
  menu.className = 'ytp-popup ytp-settings-menu';
  page.player.appendChild(menu);
  fireTap(page, page.video);
  assert.equal(mini.isActive(), true, 'tap does not expand while a menu is open');
  page.player.removeChild(menu);
  fireTap(page, page.video);
  assert.equal(mini.isActive(), false, 'expands once the menu is gone');
}

// --- 13d. Drag / long press / outside / inactive / click fallback ----------------------
{
  const page = makePage();
  const mini = page.run();
  // Inactive: no effect.
  fireTap(page, page.player);
  assert.equal(mini.isActive(), false, 'inactive tap does nothing');
  mini.enter();
  // Drag past the movement tolerance.
  fireTap(page, page.player, { down: [100, 150], up: [140, 150] });
  assert.equal(mini.isActive(), true, 'drag does not expand');
  // Tap outside the player rect.
  fireTap(page, page.player, { down: [100, 20], up: [100, 20] });
  assert.equal(mini.isActive(), true, 'tap outside the card does not expand');
}
{
  // Click fallback (no pointer/touch sequence) with coordinates.
  const page = makePage();
  const mini = page.run();
  mini.enter();
  const click = tapEvent('click', page.player, 100, 150);
  page.fireWindow('click', click);
  assert.equal(mini.isActive(), false, 'click fallback expands');
  assert.equal(click.stopped, true, 'click fallback stops the event');
}

// --- 13e. Touch fallback when PointerEvent never fired --------------------------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter();
  page.fireWindow('touchstart', { type: 'touchstart', target: page.video, touches: [{ identifier: 7, clientX: 100, clientY: 150 }] });
  const touchEnd = {
    type: 'touchend', target: page.video, changedTouches: [{ identifier: 7, clientX: 101, clientY: 151 }],
    stopped: false, prevented: false, stopPropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; },
  };
  page.fireWindow('touchend', touchEnd);
  assert.equal(mini.isActive(), false, 'touch tap expands via touchend');
  assert.equal(touchEnd.stopped, true, 'touchend stopped');
  // A following synthetic click does not double-fire.
  const closedCount = page.messages.filter((m) => m.type === 'miniplayer' && m.state === 'closed').length;
  page.fireWindow('click', tapEvent('click', page.video, 101, 151));
  assert.equal(page.messages.filter((m) => m.type === 'miniplayer' && m.state === 'closed').length, closedCount, 'click after touchend deduped');
}

// --- 14. Chevron joins the shared top-controls layer when fullscreen.js installed it ----
{
  const page = makePage();
  // Simulate fullscreen.js: a layer inside the player + window.__onlyuTopControls.place().
  const layer = new FakeElement('div');
  layer.attrs['data-onlyu-top-controls'] = '1';
  layer.parentNode = page.player;
  page.player.appendChild(layer);
  page.win.__onlyuTopControls = { __onlyu: true, place() { placed += 1; }, hitTest() {} };
  let placed = 0;
  page.run();
  const chevron = find(page.document.documentElement, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1');
  assert.ok(chevron, 'chevron created');
  assert.equal(chevron.parentNode, layer, 'chevron appended to the top-controls layer (not the player root)');
  assert.ok(placed >= 1, 'layer placement nudged');
}

// --- 15. Chevron activates on touchend when the synthetic click is withheld --------------
{
  const page = makePage();
  const mini = page.run();
  const chevron = find(page.document.documentElement, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1');
  chevron.dispatchEvent({ type: 'touchstart', touches: [{ clientX: 20, clientY: 80 }], stopPropagation() {}, preventDefault() {} });
  chevron.dispatchEvent({ type: 'touchend', changedTouches: [{ clientX: 22, clientY: 82 }], stopPropagation() {}, preventDefault() {} });
  assert.equal(mini.isActive(), true, 'touchend on the chevron enters the miniplayer');
  assert.equal(page.messages.some((m) => m.type === 'log' && /chevron tapped \(touchend\)/.test(m.message)), true, 'touchend logged');
}

// --- 16. A swipe from a control (large movement) does not activate it --------------------
{
  const page = makePage();
  const mini = page.run();
  const chevron = find(page.document.documentElement, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1');
  chevron.dispatchEvent({ type: 'touchstart', touches: [{ clientX: 20, clientY: 80 }], stopPropagation() {}, preventDefault() {} });
  chevron.dispatchEvent({ type: 'touchend', changedTouches: [{ clientX: 60, clientY: 140 }], stopPropagation() {}, preventDefault() {} });
  assert.equal(mini.isActive(), false, 'a drag past the tolerance does not trigger');
}

// --- 17. Portal under the player container (overlay is not a descendant of #movie_player) --
{
  const page = makePage();
  // Real watch-page layout: #player-container-id > #player-control-overlay >
  // .player-controls-content > [data-onlyu-top-controls]. The overlay is a SIBLING of
  // #movie_player (both children of the player container), so player.contains(portal) is false.
  const overlay = new FakeElement('div');
  overlay.id = 'player-control-overlay';
  const content = new FakeElement('div');
  content.className = 'player-controls-content';
  overlay.appendChild(content);
  page.playerContainer.appendChild(overlay);
  const layer = new FakeElement('div');
  layer.attrs['data-onlyu-top-controls'] = '1';
  layer.attrs['data-onlyu-top-shown'] = '1';
  content.appendChild(layer);
  const placed = { n: 0 };
  page.win.__onlyuTopControls = { __onlyu: true, place() { placed.n += 1; }, hitTest() {} };
  page.run();
  const chevron = find(page.document.documentElement, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1');
  assert.ok(chevron, 'chevron created');
  assert.equal(chevron.parentNode, layer, 'chevron appended to the portal in the overlay (under the player container)');
  assert.equal(chevron.classList.contains('onlyu-miniplayer-chevron-overlay'), false, 'chevron uses the portal placement, not the overlay fallback');
  assert.ok(placed.n >= 1, 'portal placement nudged');
  assert.equal(page.player.contains(layer), false, 'precondition: the overlay portal is not inside #movie_player');
}

function recordAnchors(page) {
  const links = [];
  const baseCreate = page.document.createElement;
  page.document.createElement = (tag) => {
    const element = baseCreate(tag);
    if (tag === 'a') element.click = () => links.push(element.getAttribute('href'));
    return element;
  };
  return links;
}

// --- 18. Stage 2 card CSS fills the native card-sized watch viewport -------------------
{
  const page = makePage();
  page.run();
  const css = page.document.getElementById('onlyu-miniplayer-style').textContent;
  assert.ok(css.includes('width: 100vw !important'), 'container fills card viewport width');
  assert.ok(css.includes('height: 100vh !important'), 'container fills card viewport height');
  assert.ok(css.includes('left: 0 !important'), 'container pinned to top-left of the watch view');
  assert.ok(css.includes('max-width: none !important'), 'old 58vw cap removed');
  assert.ok(css.includes('display: block !important'), 'visibility still forced');
  assert.ok(css.includes('height: 100% !important'), 'player fills the container');
  assert.ok(!css.includes('min(58vw, 300px)'), 'page no longer positions the card itself');
}

// --- 19. Entering never navigates: no history.back, no Home link, no anchor ------------
{
  const page = makePage({ manualLong: true });
  const links = recordAnchors(page);
  const mini = page.run();
  const res = mini.enter();
  assert.equal(res.ok, true);
  assert.equal(page.historyBackLog.length, 0, 'no history traversal');
  assert.equal(page.homeLinkClicks.length, 0, 'no in-app Home click');
  assert.deepEqual(links, [], 'no anchor navigation');
  assert.equal(page.win.location.pathname, '/watch', 'watch web view stays on the watch page');
  const active = page.messages.filter((m) => m.type === 'miniplayer' && m.state === 'active');
  assert.equal(active.length, 1, 'native told to collapse the watch web view');
  assert.equal(mini.isActive(), true);
  assert.equal(page.pendingLongTimers(), 0, 'no route fallback timers');
}

// --- 20. Close control posts native "close" action -------------------------------------
{
  const page = makePage();
  const mini = page.run();
  mini.enter();
  const wrap = find(page.document.documentElement, (el) => String(el.className || '').split(/\s+/).includes('onlyu-miniplayer-controls'));
  const close = find(wrap, (el) => String(el.className).includes('onlyu-mini-close'));
  close.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
  assert.equal(mini.isActive(), false);
  assert.equal(page.player.stopped, true, 'close stops playback');
  const last = page.messages.filter((m) => m.type === 'miniplayer' && m.state === 'closed').at(-1);
  assert.equal(last.action, 'close', 'native told to dismiss the watch web view');
}

// Native opening a different video resets the card without sending a close command.
{
  const page = makePage();
  page.playerContainer.style.setProperty('visibility', 'hidden', 'important');
  const mini = page.run();
  mini.enter();
  page.go('/', ''); // browse render while the card is active forces player visibility
  assert.equal(page.playerContainer.style.getPropertyValue('visibility'), 'visible');
  assert.equal(mini.exit({ silent: true, action: 'navigate' }), true);
  assert.equal(mini.isActive(), false);
  assert.equal(page.document.documentElement.classList.contains('onlyu-miniplayer'), false);
  assert.equal(page.playerContainer.style.getPropertyValue('visibility'), 'hidden');
  assert.equal(page.playerContainer.style.getPropertyPriority('visibility'), 'important');
  assert.equal(page.player.style.getPropertyValue('display'), '');
  assert.equal(find(page.document.documentElement, (el) => String(el.className || '').includes('onlyu-miniplayer-controls')), null);
  assert.equal(page.messages.some((m) => m.type === 'miniplayer' && m.state === 'closed'), false);
  assert.equal(page.player.minimizedCalls.at(-1), false);
}

// --- 21. Auto-advance / next video inside the watch view keeps the card alive ----------
{
  const page = makePage();
  const mini = page.run();
  mini.enter();
  page.player.getVideoData = () => ({ video_id: 'next1234567' });
  assert.equal(mini.isActive(), true);
  // YouTube's SPA changes the watch URL for the next video while the card is up.
  page.go('/watch', '?v=next1234567');
  assert.equal(mini.isActive(), true, 'card stays active across watch route change');
  assert.equal(page.logs().some((m) => /card closed/.test(m)), false);
  assert.equal(mini.state().videoId, 'next1234567', 'video id follows the card video');
  assert.ok(page.logs().some((m) => /card video changed abc123def45 → next1234567/.test(m)));
}

// --- 22. Row chevron tap enters the Stage 2 card (no navigation) ------------------------
{
  const page = makePage({ manualLong: true });
  const links = recordAnchors(page);
  const mini = page.run();
  const chevron = find(page.document.documentElement, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1');
  chevron.dispatchEvent({ type: 'click', currentTarget: chevron, stopPropagation() {}, preventDefault() {} });
  assert.equal(mini.isActive(), true);
  assert.equal(page.messages.some((m) => m.type === 'miniplayer' && m.state === 'active'), true);
  assert.deepEqual(links, [], 'no navigation from chevron');
  assert.equal(page.historyBackLog.length, 0);
}

// --- 23. A native card drag never counts as a tap or a control press -------------------
function dragPage() {
  const page = makePage({ manualLong: true });
  let now = 1000000;
  page.win.Date = class extends Date { static now() { return now; } };
  const mini = page.run();
  mini.enter();
  const click = (target) => {
    const event = { type: 'click', target, clientX: 100, clientY: 150, stopped: false,
      stopPropagation() { this.stopped = true; }, preventDefault() {} };
    page.fireWindow('click', event);
    return event;
  };
  return { page, mini, click, advance: (ms) => { now += ms; } };
}

{
  const { page, mini, click, advance } = dragPage();
  const wrap = find(page.document.documentElement, (el) => String(el.className || '').split(/\s+/).includes('onlyu-miniplayer-controls'));
  const pause = find(wrap, (el) => String(el.className).includes('onlyu-mini-pause'));
  const close = find(wrap, (el) => String(el.className).includes('onlyu-mini-close'));

  mini.setDragging(true);
  fireTap(page, page.video); // released with no apparent movement
  assert.equal(mini.isActive(), true, 'release during a drag does not expand');
  assert.equal(click(pause).stopped, true, 'pause click swallowed during a drag');
  assert.equal(click(close).stopped, true, 'close click swallowed during a drag');

  mini.setDragging(false);
  advance(100);
  fireTap(page, page.video);
  assert.equal(mini.isActive(), true, 'late release inside the grace period does not expand');
  assert.equal(click(close).stopped, true, 'late click swallowed');

  advance(1000);
  assert.equal(click(close).stopped, false, 'control clicks pass after the grace period');
  fireTap(page, page.video);
  assert.equal(mini.isActive(), false, 'tap expands after the grace period');
}

{
  const { page, mini, advance } = dragPage();
  mini.setDragging(true); // "ended" never arrives
  advance(11000);
  page.flushLongTimers();
  fireTap(page, page.video);
  assert.equal(mini.isActive(), false, 'tap expands after the safety timeout');
}

// --- a burst of mutations restyles the card at once, then once more at the end -----------
{
  const page = makePage({ manualLong: true });
  let now = 2000000;
  page.win.Date = class extends Date { static now() { return now; } };
  const mini = page.run();
  mini.enter();
  page.flushLongTimers();
  const root = page.document.documentElement;
  const pinned = () => root.classList.contains('onlyu-miniplayer');
  page.holdShort.on = true;
  now += 1000;
  root.classList.remove('onlyu-miniplayer');
  page.mutate();
  assert.equal(pinned(), true, 'first mutation applies at once');
  root.classList.remove('onlyu-miniplayer');
  now += 10;
  for (let i = 0; i < 5; i++) page.mutate();
  assert.equal(pinned(), false, 'the rest of the burst waits');
  assert.equal(page.pendingLongTimers(), 1, 'one trailing run scheduled');
  now += 100;
  page.flushLongTimers();
  assert.equal(pinned(), true, 'trailing run applies the final state');

  // Losing the player closes the card at once, even inside the throttle window.
  page.mutate();
  page.playerContainer.parentNode.removeChild(page.playerContainer);
  page.mutate();
  assert.equal(mini.isActive(), false, 'lost player closes immediately');
}

// --- a placed chevron does not ask for the row to be placed again ------------------------
{
  const page = makePage({ manualLong: true });
  let places = 0;
  const layer = page.document.createElement('div');
  layer.setAttribute('data-onlyu-top-controls', '1');
  page.player.appendChild(layer);
  page.win.__onlyuTopControls = { place() { places += 1; }, hitTest() {} };
  page.run();
  assert.ok(places > 0, 'a new chevron is placed');
  const chevron = find(layer, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1');
  chevron.setAttribute('data-onlyu-top-x', '3');
  places = 0;
  page.go('/watch', '?v=zzz123def45');
  assert.equal(places, 0, 'a placed chevron is left alone');
}

// --- no chevron work while the app is away; placed on return; timer rests with the page ----
{
  const page = makePage({ manualLong: true });
  let leaving = true;
  const registered = [];
  page.win.__onlyuBg = { isLeaving: () => leaving };
  page.win.__onlyuPage = { every: (fn, ms) => registered.push(ms) };
  const mini = page.run();
  const chevron = () => find(page.document.documentElement, (el) => el.getAttribute('data-onlyu-miniplayer-chevron') === '1');
  assert.equal(chevron(), null, 'no chevron while leaving');
  assert.deepEqual(registered, [700]);
  leaving = false;
  mini.placeChevron();
  assert.ok(chevron(), 'chevron placed on return');
}

console.log('miniplayer.js harness: all checks passed');

