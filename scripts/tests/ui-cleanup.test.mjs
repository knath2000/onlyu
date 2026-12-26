// Node harness for Onlyu/Scripts/ui-cleanup.js (docs/USERSCRIPTS.md §4).
// Run: node scripts/tests/ui-cleanup.test.mjs Onlyu/Scripts/ui-cleanup.js
// Focus: the "Open App" pill hider and the dark-theme / style injection.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
const messages = [];

function makeElement(opts) {
  const attrs = {};
  const node = {
    tagName: opts.tagName || 'DIV',
    textContent: opts.textContent || '',
    parentElement: null,
    rect: opts.rect || { top: 30, width: 100, height: 36 },
    visible: opts.visible !== false,
    getAttribute(name) {
      if (name === 'aria-label') return opts.ariaLabel || attrs[name] || null;
      return name in attrs ? attrs[name] : null;
    },
    setAttribute(name, value) { attrs[name] = String(value); },
    hasAttribute(name) { return name in attrs; },
    getClientRects() { return node.visible ? [{}] : []; },
    getBoundingClientRect() { return node.rect; },
    attrs,
  };
  return node;
}
function chain(parent, child) {
  child.parentElement = parent;
  return child;
}

// Header hierarchy: topbar > renderer > shape > button("Open App")
const root = makeElement({ tagName: 'HTML' });
const body = makeElement({ tagName: 'BODY' });
const topbar = chain(body, makeElement({ tagName: 'YTM-MOBILE-TOPBAR-RENDERER', rect: { top: 0, width: 393, height: 96 } }));
const renderer = chain(topbar, makeElement({ tagName: 'YT-BUTTON-RENDERER', textContent: 'Open App', rect: { top: 24, width: 104, height: 36 } }));
const shape = chain(renderer, makeElement({ tagName: 'YT-BUTTON-SHAPE', rect: { top: 24, width: 104, height: 36 } }));
const openAppButton = chain(shape, makeElement({ tagName: 'BUTTON', textContent: 'Open App', rect: { top: 24, width: 104, height: 36 } }));

const searchButton = chain(topbar, makeElement({ tagName: 'BUTTON', textContent: '', ariaLabel: 'Search', rect: { top: 24, width: 40, height: 40 } }));
const menuButton = chain(topbar, makeElement({ tagName: 'BUTTON', textContent: '', ariaLabel: 'More options', rect: { top: 24, width: 40, height: 40 } }));

// A content card whose title happens to be "Open App" but sits lower on the page: keep.
const cardLink = chain(body, makeElement({ tagName: 'A', textContent: 'Open App', rect: { top: 420, width: 180, height: 40 } }));
// A big link near the top whose text is "Open App": too wide to be the pill button: keep.
const bigTopLink = chain(body, makeElement({ tagName: 'A', textContent: 'Open App', rect: { top: 50, width: 380, height: 44 } }));
// An aria-labelled "Open in app" pill in a different wrapper: hide.
const ariaPill = chain(body, makeElement({ tagName: 'A', textContent: 'Open in app', ariaLabel: 'Open in app', rect: { top: 40, width: 120, height: 36 } }));
// A hidden/zero-size "Open App" node: keep untouched.
const zeroSize = chain(body, makeElement({ tagName: 'BUTTON', textContent: 'Open App', rect: { top: 30, width: 0, height: 0 } }));

const candidates = [renderer, shape, openAppButton, searchButton, menuButton, cardLink, bigTopLink, ariaPill, zeroSize];

// --- fake <video> elements for the thumbnail autoplay guard ---------------------
class FakeMedia {
  constructor(opts = {}) {
    this.tagName = 'VIDEO';
    this.paused = true;
    this.autoplay = true;
    this.loop = true;
    this.muted = false;
    this.currentTime = 0;
    this.nativePlayCalls = 0;
    this.pauseCalls = 0;
    this.attrs = {};
    this.srcObject = null;
    this._main = !!opts.main;
    this._inMain = !!opts.inMain;
    this._html5Wrapper = !!opts.html5Wrapper;
    this._previewContainer = !!opts.previewContainer;
    this._inVideoPreview = !!opts.inVideoPreview;
    this.classList = { contains: (name) => this._main && name === 'html5-main-video' };
  }
  getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  closest(selector) {
    if (this._inVideoPreview && /ytm-video-preview|#video-preview-portal/.test(selector)) return {};
    if (this._previewContainer && /video-preview-container|ytm-video-with-context-renderer/.test(selector)) return {};
    if (this._inMain && /#movie_player|#shorts-player/.test(selector)) return {};
    if (this._html5Wrapper && /(^|, )\.html5-video-player/.test(selector)) return {};
    return null;
  }
  play() { this.nativePlayCalls += 1; this.paused = false; return Promise.resolve('native'); }
  pause() { this.pauseCalls += 1; this.paused = true; }
  load() {}
}
globalThis.HTMLMediaElement = FakeMedia;
const originalPlay = FakeMedia.prototype.play;

// The watch-page player sits in #movie_player, which on mobile is nested inside the same
// renderer tags used by feed items (device log 15:21:21 wrongly blocked it in v0.6.0).
const mainVideo = new FakeMedia({ main: true, inMain: true, previewContainer: true });
const shortsVideo = new FakeMedia({ inMain: true });
const thumbVideo = new FakeMedia();
// Feed scroll preview: wrapped in .html5-video-player AND inside a feed thumbnail container.
const inlinePreview = new FakeMedia({ html5Wrapper: true, previewContainer: true });
const sneakyThumb = new FakeMedia();
sneakyThumb.currentTime = 12;
// Mobile feed preview: its own #movie_player inside ytm-video-preview (seen 2026-12-25).
const portalPreview = new FakeMedia({ inMain: true, inVideoPreview: true });
const videos = [mainVideo, shortsVideo, thumbVideo, inlinePreview, sneakyThumb, portalPreview];

// --- fake animated-WebP thumbnail and a static thumbnail ------------------------
function makeImg(src) {
  const attrs = { src };
  const img = {
    tagName: 'IMG',
    attrs,
    parentElement: null,
    get src() { return attrs.src || ''; },
    getAttribute(name) { return name in attrs ? attrs[name] : null; },
    setAttribute(name, value) { attrs[name] = String(value); },
    removeAttribute(name) { delete attrs[name]; },
  };
  img.currentSrc = src;
  return img;
}
const animatedImg = makeImg('https://i.ytimg.com/an_webp/dQw4w9WgXcQ/mqdefault_6s.webp?du=3000&sqp=abc');
const staticImg = makeImg('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
const images = [animatedImg, staticImg];

const docListeners = {};
const styles = [];
globalThis.window = globalThis;
globalThis.top = globalThis;
globalThis.location = { hostname: 'm.youtube.com' };
globalThis.document = {
  body,
  documentElement: root,
  head: { appendChild(node) { styles.push(node); } },
  getElementById(id) { return styles.find((s) => s.id === id) || null; },
  createElement(tag) { return { tagName: tag.toUpperCase() }; },
  querySelectorAll(selector) {
    if (selector === 'video') return videos;
    if (selector === 'img') return images;
    if (selector.includes('an_webp')) return [animatedImg];
    return candidates;
  },
  addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
};
const observerCallbacks = [];
globalThis.MutationObserver = class {
  constructor(callback) { observerCallbacks.push(callback); }
  observe() {}
};
globalThis.window.webkit = {
  messageHandlers: { onlyu: { postMessage: (message) => messages.push(message) } },
};

vm.runInThisContext(code, { filename: 'ui-cleanup.js' });

// --- install -----------------------------------------------------------------
assert.ok(
  messages.some((m) => m.type === 'scriptInstalled' && m.script === 'ui-cleanup' && m.version === '0.6.4'),
  'scriptInstalled posted'
);
assert.equal(styles.length, 1, 'style injected once');
assert.ok(styles[0].textContent.includes('[data-onlyu-hidden="1"] { display: none !important; }'), 'hidden-attr rule present');
assert.ok(styles[0].textContent.includes('ytd-ad-slot-renderer'), 'ad backup selectors still present');
assert.equal(root.hasAttribute('dark'), true, 'dark attribute set');

// --- "Open App" pill hidden with its small wrappers ----------------------------
assert.equal(openAppButton.getAttribute('data-onlyu-hidden'), '1', 'button hidden');
assert.equal(shape.getAttribute('data-onlyu-hidden'), '1', 'shape wrapper hidden');
assert.equal(renderer.getAttribute('data-onlyu-hidden'), '1', 'renderer wrapper hidden');
assert.equal(topbar.getAttribute('data-onlyu-hidden'), null, 'header container NOT hidden');
assert.equal(body.getAttribute('data-onlyu-hidden'), null, 'body NOT hidden');

// --- aria-labelled variant hidden ----------------------------------------------
assert.equal(ariaPill.getAttribute('data-onlyu-hidden'), '1', 'aria "Open in app" pill hidden');

// --- non-targets untouched ------------------------------------------------------
assert.equal(searchButton.getAttribute('data-onlyu-hidden'), null, 'search button kept');
assert.equal(menuButton.getAttribute('data-onlyu-hidden'), null, 'menu button kept');
assert.equal(cardLink.getAttribute('data-onlyu-hidden'), null, 'content card titled "Open App" lower on page kept');
assert.equal(bigTopLink.getAttribute('data-onlyu-hidden'), null, 'wide top link kept');
assert.equal(zeroSize.getAttribute('data-onlyu-hidden'), null, 'zero-size node ignored');

// --- thumbnail autoplay guard -----------------------------------------------------
// 1. The sweep pre-emptively neutralises every non-main-player video at install time.
assert.equal(thumbVideo.getAttribute('data-onlyu-preview'), '1', 'preview video marked');
assert.equal(thumbVideo.autoplay, false, 'preview autoplay disabled');
assert.equal(thumbVideo.getAttribute('autoplay'), null, 'preview autoplay attribute removed');
assert.equal(thumbVideo.muted, true, 'preview muted');
assert.equal(sneakyThumb.currentTime, 0, 'preview reset to first frame');
assert.equal(inlinePreview.getAttribute('data-onlyu-preview'), '1', 'inline preview inside .html5-video-player and a feed item is blocked');
assert.equal(inlinePreview.autoplay, false, 'inline preview autoplay disabled');
assert.equal(mainVideo.getAttribute('data-onlyu-preview'), null, 'main player video untouched');
assert.equal(shortsVideo.getAttribute('data-onlyu-preview'), null, 'Shorts player video untouched');
assert.equal(mainVideo.autoplay, true, 'main player autoplay flag untouched');

// 1b. A preview play() inside .html5-video-player is refused too.
await inlinePreview.play();
assert.equal(inlinePreview.nativePlayCalls, 0, 'inline preview play() refused even inside .html5-video-player');
assert.equal(inlinePreview.paused, true, 'inline preview stays paused');

// 1b2. A #movie_player inside ytm-video-preview is a preview, not the main player.
await portalPreview.play();
assert.equal(portalPreview.nativePlayCalls, 0, 'preview #movie_player play() refused');
assert.equal(portalPreview.getAttribute('data-onlyu-preview'), '1', 'preview #movie_player marked');

// 1c. Animated WebP/AVIF thumbnails are swapped to the static thumbnail for the same id.
assert.equal(animatedImg.getAttribute('src'), 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg', 'animated thumbnail replaced by static thumbnail');
assert.equal(animatedImg.getAttribute('data-onlyu-preview'), '1', 'animated thumbnail marked');
assert.equal(staticImg.getAttribute('src'), 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg', 'static thumbnail left alone');
assert.equal(staticImg.getAttribute('data-onlyu-preview'), null, 'static thumbnail not marked');
assert.ok(messages.some((m) => m.type === 'log' && m.script === 'ui-cleanup' && /froze animated thumbnail/.test(m.message)), 'frozen animated thumbnail logged');
assert.ok(messages.some((m) => m.type === 'log' && m.script === 'ui-cleanup' && /blocked preview video/.test(m.message)), 'blocked preview video logged');

// 2. play() on a preview is refused synchronously (never reaches the native play()).
await thumbVideo.play();
assert.equal(thumbVideo.nativePlayCalls, 0, 'preview play() does not reach the native implementation');
assert.equal(thumbVideo.paused, true, 'preview stays paused');
assert.equal(thumbVideo.muted, true, 'preview stays muted');

// 3. play() on the main player and on Shorts still reaches the native implementation.
await mainVideo.play();
assert.equal(mainVideo.nativePlayCalls, 1, 'main player play() allowed');
assert.equal(mainVideo.paused, false, 'main player plays');
await shortsVideo.play();
assert.equal(shortsVideo.nativePlayCalls, 1, 'Shorts player play() allowed');

// 4. A preview that started through some other path is paused by the capture 'play' listener.
await originalPlay.call(sneakyThumb);
assert.equal(sneakyThumb.paused, false, 'precondition: sneaky preview is playing');
const playEvent = { target: sneakyThumb };
for (const fn of docListeners.play || []) fn(playEvent);
assert.equal(sneakyThumb.paused, true, 'preview paused on play event');
assert.ok(sneakyThumb.pauseCalls >= 1, 'pause() called on preview');
assert.equal(sneakyThumb.currentTime, 0, 'preview reset to first frame on play event');
assert.equal(mainVideo.paused, false, 'main player keeps playing after a preview play event');
for (const fn of docListeners.play || []) fn({ target: mainVideo });
assert.equal(mainVideo.paused, false, 'play event for the main player leaves it alone');

// --- only new nodes are searched between full scans ------------------------------
{
  const added = makeImg('https://i.ytimg.com/an_webp/AAAAAAAAAAA/mqdefault_6s.webp');
  const card = { nodeType: 1, matches: () => false, querySelectorAll: (s) => (s.includes('an_webp') ? [added] : []) };
  const queried = [];
  const originalQuery = document.querySelectorAll;
  document.querySelectorAll = (selector) => { queried.push(selector); return originalQuery(selector); };
  for (const callback of observerCallbacks) callback([{ addedNodes: [card, { nodeType: 3 }], removedNodes: [] }]);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(added.getAttribute('src'), 'https://i.ytimg.com/vi/AAAAAAAAAAA/hqdefault.jpg', 'added animated thumbnail frozen');
  assert.ok(!queried.includes('img') && !queried.includes('video'), 'no whole-page search between full scans');
  document.querySelectorAll = originalQuery;
}

// --- a reused image that turns animated is caught by its load -----------------------
{
  const reused = makeImg('https://i.ytimg.com/vi/BBBBBBBBBBB/hqdefault.jpg');
  reused.attrs.src = reused.currentSrc = 'https://i.ytimg.com/an_webp/BBBBBBBBBBB/mqdefault_6s.webp';
  for (const fn of docListeners.load || []) fn({ target: reused });
  assert.equal(reused.getAttribute('src'), 'https://i.ytimg.com/vi/BBBBBBBBBBB/hqdefault.jpg', 'reused image frozen on load');
}

console.log('ui-cleanup.js harness: all checks passed');
