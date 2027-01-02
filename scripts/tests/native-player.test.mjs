// Node harness for Onlyu/Scripts/native-player.js (docs/USERSCRIPTS.md §11).
// Run: node scripts/tests/native-player.test.mjs Onlyu/Scripts/native-player.js
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');

function element(tag) {
  return {
    tagName: tag.toUpperCase(),
    attrs: {},
    children: [],
    listeners: {},
    parentNode: null,
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      this.children.splice(this.children.indexOf(child), 1);
      child.parentNode = null;
    },
    fire(type, extra = {}) {
      for (const fn of this.listeners[type] || []) {
        fn({ type, stopPropagation() {}, preventDefault() {}, ...extra });
      }
    },
  };
}

function makePage({ role = 'watch', pathname = '/watch', search = '?v=abcdefghijk' } = {}) {
  const messages = [];
  const calls = [];
  const timers = [];
  const layer = element('div');
  const head = element('head');
  const video = { currentTime: 42.5, playbackRate: 1.5, paused: false, ended: false, duration: 600 };
  const data = { title: 'A title', author: 'A channel', isLive: false };
  const rect = { left: 0, top: 60, width: 393, height: 221 };
  const classes = new Set();
  const box = new Set(['player-container', 'sticky-player']);
  const observers = [];
  let top = 0;
  const pressed = new Set();
  const responses = {};
  const nodes = {};
  const rows = [];
  const docListeners = {};
  const player = {};

  const document = {
    head,
    documentElement: { classList: {
      contains: (name) => classes.has(name),
      toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); },
    } },
    createElement: element,
    createElementNS: (ns, tag) => element(tag),
    getElementById(id) {
      if (id === 'movie_player') {
        return {
          getVideoData: () => data,
          seekTo: (t, ahead) => calls.push(['player-seek', t, ahead]),
          getWatchNextResponse: () => responses.next,
          getPlayerResponse: () => responses.player,
          ...player,
        };
      }
      if (id === 'player-container-id') {
        return { getBoundingClientRect: () => ({ ...rect }), classList: {
          contains: (name) => box.has(name), add: (name) => box.add(name), remove: (name) => box.delete(name),
        } };
      }
      return head.children.find((c) => c.id === id) || null;
    },
    querySelector(selector) {
      if (selector === '[data-onlyu-top-controls="1"]') return layer;
      if (selector === '[data-onlyu-native-button="1"]') {
        return layer.children.find((c) => c.getAttribute('data-onlyu-native-button') === '1') || null;
      }
      if (nodes[selector]) return nodes[selector];
      if (/^(like|dislike)-button-view-model button$/.test(selector)) {
        return pressed.has(selector.split('-')[0]) ? { getAttribute: () => 'true' } : null;
      }
      if (/(^|\s)video(\b(?!-)|$)/.test(selector)) return video;
      return null;
    },
    querySelectorAll: () => rows,
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
  };
  const window = {
    __onlyuRole: role,
    __onlyuTopControls: { place: () => { top += 1; } },
    __onlyuBg: {
      remotePause() { calls.push(['pause']); video.paused = true; },
      remotePlay() { calls.push(['play']); video.paused = false; },
      remoteSeek(t) { calls.push(['seek', t]); video.currentTime = t; },
    },
    webkit: { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } },
    location: { hostname: 'm.youtube.com', origin: 'https://m.youtube.com', pathname, search },
    innerWidth: 393,
    scrollX: 0,
    scrollY: 0,
    ytcfg: { get: (key) => ({ HL: 'en', GL: 'US' })[key] },
    addEventListener() {},
    scrollTo: () => calls.push(['top']),
  };
  window.XMLHttpRequest = class {
    loads = [];
    open(method, url) { this.url = url; }
    addEventListener(type, fn) { this.loads.push(fn); }
  };
  window.MutationObserver = class {
    constructor(fn) { this.fn = fn; }
    observe() { observers.push(this); }
    disconnect() { observers.splice(observers.indexOf(this), 1); }
  };
  window.window = window;
  window.top = window;
  const context = {
    window, document, location: window.location,
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    setTimeout: (fn) => { fn(); return 0; }, Number,
    clearInterval: (id) => { timers[id - 1] = null; },
    Date, Math, JSON, String, Object, Infinity, isFinite, URL, Array,
  };
  vm.runInNewContext(code, context, { filename: 'native-player.js' });
  return {
    api: window.__onlyuNativePlayer,
    window, messages, calls, layer, player, head, video, data, rect, classes, pressed, responses, nodes, rows, box,
    mutate: () => observers.slice().forEach((o) => o.fn()),
    placed: () => top,
    play: (target = video) => (docListeners.play || []).forEach((fn) => fn({ target })),
    media: (type, target = video) => (docListeners[type] || []).forEach((fn) => fn({ type, target })),
    button: () => document.querySelector('[data-onlyu-native-button="1"]'),
    tick: () => timers.filter(Boolean).forEach((fn) => fn()),
    sent: (action) => messages.filter((m) => m.type === 'nativePlayer' && m.action === action),
  };
}

// --- the button, and what a tap reports -------------------------------------------
{
  const page = makePage();
  assert.ok(page.button(), 'button added to the top row');
  assert.equal(page.placed(), 1, 'fullscreen.js is asked to place it');
  assert.equal(page.sent('request').length, 0, 'nothing is asked before a tap');

  page.window.scrollY = 30;
  page.button().fire('click');
  page.button().fire('click');
  const sent = page.sent('request');
  assert.equal(sent.length, 1, 'one request per tap');
  assert.equal(sent[0].videoId, 'abcdefghijk');
  assert.equal(sent[0].time, 42.5);
  assert.equal(sent[0].rate, 1.5);
  assert.equal(sent[0].title, 'A title');
  assert.equal(sent[0].channel, 'A channel');
  assert.deepEqual([sent[0].x, sent[0].y, sent[0].width, sent[0].height, sent[0].viewportWidth],
    [0, 90, 393, 221, 393], 'position in document coordinates');
  assert.equal(page.calls.length, 0, 'the web video keeps playing while the stream loads');
}

// --- hidden on Shorts, live, off the watch page and in the miniplayer ------------------
{
  assert.ok(!makePage({ pathname: '/shorts/abcdefghijk', search: '' }).button(), 'no button on Shorts');
  const page = makePage();
  page.data.isLive = true;
  page.tick();
  assert.ok(!page.button(), 'no button on a live video');
  page.data.isLive = false;
  page.tick();
  assert.ok(page.button(), 'back for a normal video');
  page.classes.add('onlyu-miniplayer');
  page.tick();
  assert.ok(!page.button(), 'no button in the miniplayer');
  const browse = makePage({ role: 'browse' });
  assert.ok(!browse.button(), 'nothing on the browse web view');
  assert.equal(browse.api.passive, true);
}

// --- hand-over pauses with the strict pause, and hands back -----------------------
{
  const page = makePage();
  assert.equal(JSON.parse(page.api.handover('another-id')).ok, false, 'another video is refused');
  assert.equal(page.calls.length, 0);
  const answer = JSON.parse(page.api.handover('abcdefghijk'));
  assert.deepEqual(answer, { ok: true, time: 42.5, playing: true, rate: 1.5 });
  assert.deepEqual(page.calls, [['pause']]);

  page.calls.length = 0;
  assert.equal(page.api.restore('abcdefghijk', 100, true, 2), true);
  assert.deepEqual(page.calls, [['player-seek', 100, true], ['seek', 100], ['play']],
    'YouTube\'s player is told the position before playback resumes');
  assert.equal(page.video.playbackRate, 2);

  page.calls.length = 0;
  page.api.restore('abcdefghijk', 120, false, 1);
  assert.deepEqual(page.calls, [['player-seek', 120, true], ['seek', 120]], 'a paused video stays paused');

  page.calls.length = 0;
  assert.equal(page.api.restore('another-id', 5, true, 1), false);
  assert.equal(page.calls.length, 0, 'another video is left alone');
}

// --- position is reported again only while active, and only when it changes ----------
{
  const page = makePage();
  page.api.reportRect();
  assert.equal(page.sent('rect').length, 0);
  page.api.setState('active');
  assert.deepEqual(page.calls, [['pause']], 'a reloaded page playing under native is paused');
  assert.equal(page.sent('rect').length, 1);
  page.tick();
  assert.equal(page.sent('rect').length, 1, 'unchanged');
  page.rect.width = 844;
  page.tick();
  assert.equal(page.sent('rect').length, 2, 'resized');

  assert.equal(page.api.isActive(), true);
  page.api.followRect(false);
  page.rect.width = 200;
  page.tick();
  assert.equal(page.sent('rect').length, 2, 'not while native is elsewhere');
  page.rect.width = 844;
  page.api.followRect(true);
  assert.equal(page.sent('rect').length, 3, 'told once on the way back, though unchanged');
  page.api.followRect(false);
  page.api.setState('idle');
  assert.equal(page.api.isActive(), false);
  page.api.setState('active');
  assert.equal(page.sent('rect').length, 4, 'a new start follows again');
  page.api.setState('idle');
  page.rect.width = 393;
  page.tick();
  assert.equal(page.sent('rect').length, 4);

  page.api.setState('loading');
  assert.equal(page.button().getAttribute('aria-busy'), 'true');
  page.button().fire('click');
  assert.equal(page.sent('request').length, 0, 'no second request while loading');
}

// --- the page draws the picture under Onlyu's controls ------------------------------
{
  const page = makePage();
  const shown = () => page.sent('page');
  const last = () => shown()[shown().length - 1];
  page.video.readyState = 4;
  page.video.buffered = { length: 1, start: () => 0, end: () => 190 };
  page.data.video_id = 'abcdefghijk';
  assert.equal(page.api.restore('abcdefghijk', 100, true, 2, true), true);
  assert.deepEqual(page.calls, [['player-seek', 100, true], ['seek', 100], ['play']], 'the web video plays');
  assert.ok(page.classes.has('onlyu-page-picture'), 'YouTube\'s controls are hidden');
  assert.ok(!page.classes.has('onlyu-page-needs'));
  assert.equal(page.sent('rect').length, 1, 'native is told where the picture is');
  page.play();
  assert.equal(page.video.paused, false, 'the web video isn\'t held paused');
  assert.equal(page.api.isActive(), false, 'AVPlayer isn\'t what plays');

  const first = last();
  assert.equal(first.videoId, 'abcdefghijk');
  assert.deepEqual([first.time, first.duration, first.buffered, first.rate], [100, 600, 190, 2]);
  assert.deepEqual([first.playing, first.waiting, first.ended, first.live, first.needs, first.picture, first.pip],
    [true, false, false, false, false, true, false]);

  page.video.paused = true;
  page.media('pause');
  assert.equal(last().playing, false, 'a pause is told at once');
  const before = shown().length;
  page.tick();
  page.tick();
  assert.equal(shown().length, before, 'nothing new while paused');
  page.video.paused = false;
  page.video.readyState = 2;
  page.media('waiting');
  assert.equal(last().waiting, true);
  page.video.readyState = 4;
  page.media('playing');
  assert.equal(last().waiting, false);
  const other = shown().length;
  page.media('pause', {});
  assert.equal(shown().length, other, 'another video on the page is ignored');

  // Full screen: the player fills the view, wherever the page was scrolled to.
  page.api.fillScreen(true);
  assert.ok(page.classes.has('onlyu-page-fullscreen'));
  // YouTube takes it off when its player fills the view, and the queue no longer knows the player.
  page.box.delete('sticky-player');
  page.mutate();
  assert.ok(page.box.has('sticky-player'), 'it still counts as the watch page\'s player');
  page.api.fillScreen(false);
  assert.ok(!page.classes.has('onlyu-page-fullscreen'));
  page.box.delete('sticky-player');
  page.mutate();
  assert.ok(!page.box.has('sticky-player'), 'outside full screen YouTube decides');
  assert.equal(page.api.fullscreen(), true, 'the page\'s own full screen request goes to Onlyu');
  assert.equal(page.sent('fullscreen').length, 1);

  const reports = shown().length;
  page.api.keepPage();
  assert.equal(shown().length, reports, 'already so');
  page.api.setState('idle');
  page.api.keepPage();
  assert.ok(page.classes.has('onlyu-page-picture'), 'a reloaded page is told again');

  // While the next video loads YouTube's controls stay hidden.
  page.api.setState('held');
  assert.ok(page.classes.has('onlyu-page-picture'));
  const held = shown().length;
  page.media('playing');
  assert.equal(shown().length, held, 'no reports once native has the video');
  page.api.setState('idle');
  assert.ok(!page.classes.has('onlyu-page-picture'), 'the page is as it was');
  page.api.restore('abcdefghijk', -1, true, -1);
  assert.ok(!page.classes.has('onlyu-page-picture'), 'the web player that the user chose keeps its controls');

  const css = page.head.children.map((c) => c.textContent).join('\n');
  for (const part of ['#player-control-container', '#player-control-overlay', '#player-endscreen-container',
    '.onlyu-miniplayer-controls', '[data-onlyu-top-controls="1"]']) {
    assert.ok(css.includes(part), `${part} is hidden`);
  }
  assert.ok(css.includes(':not(.ytp-caption-window-container)'), 'captions stay');
}

// --- what Onlyu's controls ask of the page -------------------------------------------
{
  const page = makePage();
  page.data.video_id = 'abcdefghijk';
  page.video.readyState = 4;
  const does = (...args) => { page.calls.length = 0; return page.api.control('abcdefghijk', ...args); };
  assert.equal(does('pause'), false, 'only while the page draws the picture');
  page.api.restore('abcdefghijk', -1, true, -1, true);
  assert.equal(does('pause'), true);
  assert.deepEqual(page.calls, [['pause']]);
  does('play');
  assert.deepEqual(page.calls, [['play']]);
  does('seek', 30);
  assert.deepEqual(page.calls, [['player-seek', 30, true], ['seek', 30]]);
  page.calls.length = 0;
  assert.equal(page.api.control('another-id', 'pause'), false);
  assert.equal(page.calls.length, 0, 'another video is left alone');

  page.player.setPlaybackRate = (r) => page.calls.push(['rate', r]);
  does('speed', 1.25);
  assert.deepEqual([page.calls, page.video.playbackRate], [[['rate', 1.25]], 1.25]);
  does('loop', true);
  assert.equal(page.video.loop, true);

  const fs = { pip: false };
  page.window.__onlyuFs = {
    enterPiP() { fs.pip = true; return true; }, exitPiP() { fs.pip = false; return true; }, isInPiP: () => fs.pip,
  };
  assert.equal(does('pip'), true);
  assert.equal(fs.pip, true);
  does('pip');
  assert.equal(fs.pip, false, 'again leaves it');

  assert.deepEqual(JSON.parse(page.api.menu('abcdefghijk')), { qualities: [], quality: 0, playing: 0, captions: [], caption: -1 },
    'nothing to choose from');
  const tracks = [{ languageCode: 'en', displayName: 'English' }, { languageCode: 'en', kind: 'asr', displayName: 'English (auto)' }];
  let track = {};
  page.player.getAvailableQualityLevels = () => ['hd1080', 'large', 'auto'];
  page.player.getPlaybackQuality = () => 'large';
  page.player.setPlaybackQualityRange = (a, b) => page.calls.push(['quality', a, b]);
  page.player.loadModule = () => {};
  page.player.getOption = (module, name) => (name === 'tracklist' ? tracks : track);
  page.player.setOption = (module, name, value) => { track = value; };
  assert.deepEqual(JSON.parse(page.api.menu('abcdefghijk')),
    { qualities: [1080, 480], quality: 0, playing: 480, captions: ['English', 'English (auto)'], caption: -1 });
  does('quality', 1080);
  assert.deepEqual(page.calls, [['quality', 'hd1080', 'hd1080']]);
  assert.equal(JSON.parse(page.api.menu('abcdefghijk')).quality, 1080);
  does('quality', 0);
  assert.deepEqual(page.calls, [['quality', 'auto', 'auto']]);
  does('caption', 1);
  assert.equal(track, tracks[1]);
  assert.equal(JSON.parse(page.api.menu('abcdefghijk')).caption, 1);
  does('caption', -1);
  assert.deepEqual(Object.keys(track), []);
  assert.equal(page.api.menu('another-id'), null);
}

// --- live, and what only YouTube's own buttons can answer ----------------------------
{
  const page = makePage();
  const last = () => page.sent('page').slice(-1)[0];
  page.data.video_id = 'abcdefghijk';
  page.video.readyState = 4;
  // Known before the video itself has begun.
  page.responses.player = { videoDetails: { videoId: 'abcdefghijk', isLive: true }, playabilityStatus: { status: 'OK' } };
  const shot = JSON.parse(page.api.snapshot('abcdefghijk'));
  assert.equal(shot.live, true);
  assert.equal(shot.unplayable, false);
  page.video.duration = Infinity;
  page.api.restore('abcdefghijk', -1, true, -1, true);
  assert.equal(last().live, true);
  assert.equal(last().duration, 0);
  page.responses.player.playabilityStatus = { status: 'LIVE_STREAM_OFFLINE' };
  assert.equal(JSON.parse(page.api.snapshot('abcdefghijk')).unplayable, true);

  page.responses.player.playabilityStatus = { status: 'OK' };
  page.tick();
  assert.equal(last().needs, false);
  let ad = -1;
  page.player.getAdState = () => ad;
  ad = 1;
  page.tick();
  assert.equal(last().needs, true, 'an ad');
  assert.ok(page.classes.has('onlyu-page-needs'), 'its buttons can be tapped');
  ad = -1;
  page.tick();
  assert.equal(last().needs, false);
  assert.ok(!page.classes.has('onlyu-page-needs'));
  for (const status of ['LOGIN_REQUIRED', 'CONTENT_CHECK_REQUIRED', 'AGE_CHECK_REQUIRED', 'UNPLAYABLE', 'ERROR']) {
    page.responses.player.playabilityStatus = { status };
    page.tick();
    assert.equal(last().needs, true, status);
  }
  page.responses.player.playabilityStatus = { status: 'OK' };
  page.data.errorCode = 'html5.unsupportedads';
  page.tick();
  assert.equal(last().needs, true, 'a player error');
  page.data.errorCode = null;
  page.tick();
  assert.equal(last().needs, false);
}

// --- the page says "Video unavailable" itself, and its player still has the previous video ---
{
  const page = makePage();
  const now = Date.now;
  let at = now();
  Date.now = () => at;
  page.data.video_id = 'previousone';
  page.data.title = 'Previous';
  page.video.readyState = 4;
  assert.equal(page.api.snapshot('abcdefghijk'), null);
  page.nodes['.player-error-overlay'] = { getBoundingClientRect: () => ({ width: 393, height: 221 }) };
  assert.equal(page.api.snapshot('abcdefghijk'), null, 'it may still be the previous page\'s');
  at += 1000;
  const shot = JSON.parse(page.api.snapshot('abcdefghijk'));
  assert.deepEqual([shot.unplayable, shot.live, shot.started, shot.title], [true, false, false, '']);
  page.calls.length = 0;
  assert.equal(page.api.restore('abcdefghijk', -1, true, -1, true), true);
  assert.equal(page.calls.length, 0, 'the previous video isn\'t played');
  const told = page.sent('page').slice(-1)[0];
  assert.deepEqual([told.needs, told.playing, told.picture, told.time], [true, false, false, 0]);
  page.nodes['.player-error-overlay'] = null;
  page.data.video_id = 'abcdefghijk';
  page.tick();
  assert.equal(page.sent('page').slice(-1)[0].needs, false, 'gone again');
  Date.now = now;
}

// --- the end: YouTube's own autoplay is cancelled, Onlyu decides -----------------------
{
  const page = makePage();
  page.data.video_id = 'abcdefghijk';
  page.video.readyState = 4;
  const cancel = { click: () => page.calls.push(['cancel']) };
  page.api.restore('abcdefghijk', -1, true, -1, true);
  page.nodes['player-endscreen [data-has-timer-countdown="true"] button'] = cancel;
  page.nodes['player-endscreen a[href*="/watch?"]'] = { getAttribute: () => '/watch?v=suggestion1&pp=x' };
  page.calls.length = 0;
  page.tick();
  assert.equal(page.calls.length, 0, 'not before the end');
  page.video.ended = true;
  page.video.paused = true;
  page.media('ended');
  assert.equal(page.sent('page').slice(-1)[0].ended, true);
  page.tick();
  assert.ok(page.calls.some((c) => c[0] === 'cancel'), 'its countdown is cancelled');
  assert.equal(page.sent('page').slice(-1)[0].next, 'suggestion1', 'what it would have played is kept');
  page.calls.length = 0;
  page.api.setState('idle');
  page.media('ended');
  page.tick();
  assert.equal(page.calls.length, 0, 'the chosen web player keeps its autoplay');
}

// --- details come only from data about the open video -----------------------------
{
  const chapter = (title, ms) => ({ chapterRenderer: { title: { runs: [{ text: title }] }, timeRangeStartMillis: ms } });
  const next = (id) => ({
    currentVideoEndpoint: { watchEndpoint: { videoId: id } },
    playerOverlays: { markersMap: [{ value: { chapters: [chapter('Two', 61000), chapter('One', 0)] } }] },
    contents: {
      autoplay: { autoplayVideo: { watchEndpoint: { videoId: 'nextvideo01' } } },
      rows: [{ lockupViewModel: { contentId: 'nextvideo01', metadata: { lockupMetadataViewModel: { title: { content: 'Next title' } } } } }],
    },
  });
  const spec = 'https://i.ytimg.com/sb/x/storyboard3_L$L/$N.jpg?sqp=a|48#27#100#10#10#0#default#rs$A'
    + '|160#90#113#5#5#10000#M$M#rs$B|320#180#113#3#3#10000#M$M#rs$C';
  const playerResponse = (id) => ({ videoDetails: { videoId: id }, storyboards: { playerStoryboardSpecRenderer: { spec } } });

  const page = makePage();
  page.responses.next = next('abcdefghijk');
  page.responses.player = playerResponse('abcdefghijk');
  page.pressed.add('like');
  const details = JSON.parse(page.api.details('abcdefghijk'));
  assert.deepEqual(details.chapters, [{ title: 'One', start: 0 }, { title: 'Two', start: 61 }]);
  assert.deepEqual(details.storyboard, {
    width: 160, height: 90, count: 113, columns: 5, rows: 5, interval: 10,
    url: 'https://i.ytimg.com/sb/x/storyboard3_L1/M$M.jpg?sqp=a&sigh=rs$B',
  });
  assert.deepEqual(details.upNext, { id: 'nextvideo01', title: 'Next title' });
  assert.equal(details.likeState, 'like');

  // The player still describes the previous video: the page's first data is used if it matches.
  page.responses.next = next('previousone');
  page.responses.player = playerResponse('previousone');
  page.pressed.clear();
  const stale = JSON.parse(page.api.details('abcdefghijk'));
  assert.deepEqual([stale.chapters, stale.storyboard, stale.upNext, stale.likeState], [[], null, null, 'none']);
  page.window.ytInitialData = next('abcdefghijk');
  assert.equal(JSON.parse(page.api.details('abcdefghijk')).chapters.length, 2);

  assert.equal(page.api.details('another-id'), null, 'the page is not on that video');
}

// --- like, counts and the page's own panels ----------------------------------------
{
  const page = makePage();
  const node = (name, label = '', text = '') => ({
    textContent: text,
    getAttribute: (key) => (key === 'aria-label' ? label : key === 'aria-pressed' ? String(page.pressed.has(name)) : null),
    click: () => page.calls.push(['click', name]),
  });
  const like = 'like-button-view-model button';
  const comments = 'yt-video-metadata-carousel-view-model[role="button"], [aria-label="Comments"]';
  const more = 'yt-compactify-video-action-bar-view-model yt-overflow-menu-button-view-model button';

  assert.equal(page.api.rate('abcdefghijk', 'like'), null, 'no button, nothing pressed');
  assert.equal(page.api.openPanel('abcdefghijk', 'comments'), false);
  page.nodes[like] = node('like', 'like this video along with 576,094 other people');
  page.nodes[comments] = node('comments', 'Comments', 'Comments9.8KFirst!');
  page.nodes[more] = node('more');

  assert.equal(page.api.rate('another-id', 'like'), null, 'another video is left alone');
  assert.equal(page.api.rate('abcdefghijk', 'like'), 'none');
  assert.deepEqual(page.calls, [['click', 'like']]);
  page.pressed.add('like');
  assert.equal(page.api.currentLike('abcdefghijk'), 'like');
  assert.equal(page.api.currentLike('another-id'), null);
  assert.deepEqual(JSON.parse(page.api.details('abcdefghijk')).counts, { likes: '576K', comments: '9.8K' });

  page.calls.length = 0;
  assert.equal(page.api.openPanel('abcdefghijk', 'comments'), true);
  assert.deepEqual(page.calls, [['top'], ['click', 'comments']]);

  page.calls.length = 0;
  page.rows.push({ textContent: 'Save to Watch later', click: () => page.calls.push(['click', 'later']) },
    { textContent: 'Save', click: () => page.calls.push(['click', 'save']) });
  assert.equal(page.api.openPanel('abcdefghijk', 'save'), true);
  assert.deepEqual(page.calls, [['top'], ['click', 'more'], ['click', 'save']]);
}

// --- what native reads to start by itself, and the pause it holds ------------------
{
  const page = makePage();
  page.video.readyState = 1;
  assert.equal(page.api.snapshot('another-id'), null);
  assert.equal(JSON.parse(page.api.snapshot('abcdefghijk')).started, false);
  page.video.readyState = 4;
  const shot = JSON.parse(page.api.snapshot('abcdefghijk'));
  assert.equal(shot.started, true);
  assert.equal(shot.live, false);
  assert.equal(shot.width, 393);
  assert.equal(shot.title, 'A title');
  assert.equal(shot.startAt, null, 'nothing remembered');
  page.responses.player = { videoDetails: { videoId: 'abcdefghijk' }, playerConfig: { playbackStartConfig: { startSeconds: 1633 } } };
  assert.equal(JSON.parse(page.api.snapshot('abcdefghijk')).startAt, 1633, 'where YouTube resumes');
  page.responses.player.videoDetails.videoId = 'zzzzzzzzzzz';
  assert.equal(JSON.parse(page.api.snapshot('abcdefghijk')).startAt, null, 'not another video\'s');
  page.api.setState('active');
  page.video.paused = true;
  page.video.currentTime = 0;
  assert.equal(JSON.parse(page.api.snapshot('abcdefghijk')).started, true, 'data is enough while native plays');
  page.data.video_id = 'zzzzzzzzzzz';
  assert.equal(page.api.snapshot('abcdefghijk'), null, 'the player still has the previous video');
}

// --- auto-generated captions, read from the player's own request --------------------
{
  const page = makePage();
  assert.equal(page.api.autoCaptions('another-id'), null);
  assert.equal(page.api.autoCaptions('abcdefghijk'), null, 'nothing loaded yet');
  const load = (url, events) => {
    const request = new page.window.XMLHttpRequest();
    request.open('GET', url);
    request.status = 200;
    request.responseType = '';
    request.responseText = JSON.stringify({ events });
    for (const fn of request.loads) fn();
  };
  load('/api/timedtext?v=abcdefghijk&lang=en', [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'manual' }] }]);
  load('/api/timedtext?v=abcdefghijk&kind=asr&tlang=fr', [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'translated' }] }]);
  assert.equal(page.api.autoCaptions('abcdefghijk'), null, 'only the spoken, automatic track');
  load('/api/timedtext?v=abcdefghijk&kind=asr&lang=en', [
    { tStartMs: 1000, dDurationMs: 4000, segs: [{ utf8: 'hello' }, { utf8: ' there' }] },
    { tStartMs: 2000, segs: [{ utf8: '\n' }] },
    { tStartMs: 3000, dDurationMs: 2000, segs: [{ utf8: 'again' }] },
  ]);
  assert.deepEqual(JSON.parse(page.api.autoCaptions('abcdefghijk')), [[1, 5, 'hello there'], [3, 5, 'again']]);
  page.responses.player = {
    videoDetails: { videoId: 'abcdefghijk' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [
      { languageCode: 'de', name: { runs: [{ text: 'German' }] } },
      { languageCode: 'en', kind: 'asr', name: { runs: [{ text: 'English (auto-generated)' }] } },
    ] } },
  };
  assert.deepEqual(JSON.parse(page.api.details('abcdefghijk')).autoCaption,
    { language: 'en', name: 'English (auto-generated)' });
}

// --- a full screen request from the page is passed on while active --------------------
{
  const page = makePage();
  assert.equal(page.api.fullscreen(), false, 'the web player keeps its own full screen');
  page.api.setState('loading');
  assert.equal(page.api.fullscreen(), false);
  assert.equal(page.sent('fullscreen').length, 0);
  page.api.setState('active');
  assert.equal(page.api.fullscreen(), true);
  assert.equal(page.api.fullscreen(), true, 'a repeat is still taken');
  assert.equal(page.sent('fullscreen').length, 1, 'one message per swipe');
  assert.equal(page.sent('fullscreen')[0].videoId, 'abcdefghijk');
}

// --- held: paused until the user answers, without position reports -------------------
{
  const page = makePage();
  assert.equal(page.api.version, '0.10.0');
  page.api.setState('held');
  assert.deepEqual(page.calls, [['pause']], 'paused at once');
  page.tick();
  assert.equal(page.sent('rect').length, 0, 'no position reports');
  assert.equal(page.api.fullscreen(), false);
  page.button().fire('click');
  assert.equal(page.sent('request').length, 0, 'the button waits too');

  page.calls.length = 0;
  page.play();
  assert.deepEqual(page.calls, [['pause']], 'a play by the page is paused again');
  page.play({});
  assert.equal(page.calls.length, 1, 'other videos are left alone');

  page.video.currentTime = 0;
  page.video.readyState = 1;
  assert.equal(JSON.parse(page.api.snapshot('abcdefghijk')).started, false);
  page.video.readyState = 2;
  assert.equal(JSON.parse(page.api.snapshot('abcdefghijk')).started, true, 'data is enough when held');

  page.calls.length = 0;
  assert.equal(page.api.restore('abcdefghijk', 77, true, 1.25), true);
  assert.deepEqual(page.calls, [['player-seek', 77, true], ['seek', 77], ['play']], 'handed to the web player');
  assert.equal(page.video.playbackRate, 1.25);
  page.play();
  assert.equal(page.calls.length, 3, 'and no longer held');

  page.api.setState('held');
  page.calls.length = 0;
  page.api.restore('abcdefghijk', -1, true, -1);
  assert.deepEqual(page.calls, [['play']], 'without a position YouTube\'s own is kept');
  assert.equal(page.video.playbackRate, 1.25);
}

// --- YouTube's history: what native played, sent as the page's player would ----------
{
  const flush = () => new Promise((done) => setImmediate(done));
  const tracked = (id, host = 's.youtube.com') => ({
    videoDetails: { videoId: id },
    playerConfig: { vssClientConfig: { vssUsePostRequest: true } },
    playbackTracking: {
      videostatsPlaybackUrl: { baseUrl: `https://${host}/api/stats/playback?docid=${id}&ei=EVENT&of=SECRET&len=600` },
      videostatsWatchtimeUrl: { baseUrl: `https://${host}/api/stats/watchtime?docid=${id}&ei=EVENT&of=SECRET&len=600` },
    },
  });
  const make = (status = () => 204) => {
    const page = makePage();
    page.requests = [];
    page.window.fetch = async (address, options) => {
      const url = new URL(address);
      page.requests.push({ url, options, kind: url.pathname.split('/').pop(), q: Object.fromEntries(url.searchParams) });
      const code = status(page.requests.length);
      return { ok: code < 300, status: code };
    };
    page.responses.player = tracked('abcdefghijk');
    return page;
  };
  const details = (stretches, extra = {}) =>
    ({ id: 'nativeplaybackid', state: 'playing', final: false, elapsed: 10, stretches, ...extra });

  let page = make();
  page.window.ytcfg.get = (key) => ({ SESSION_INDEX: 0, DELEGATED_SESSION_ID: 'channel', INNERTUBE_CLIENT_NAME: 'MWEB' })[key];
  assert.equal(page.api.report('zzzzzzzzzzz', details([[0, 1, 1]])), false, 'the page is on another video');
  assert.equal(page.api.report('abcdefghijk', details([[5, 15, 1]])), true);
  await flush();
  assert.deepEqual(page.requests.map((r) => r.kind), ['playback', 'watchtime']);
  const watch = page.requests[1];
  assert.equal(watch.url.origin, 'https://m.youtube.com', 'the page\'s own host');
  assert.equal(watch.options.method, 'POST');
  assert.equal(watch.options.credentials, 'include');
  assert.deepEqual({ ...watch.options.headers }, { 'X-Goog-AuthUser': '0', 'X-Goog-PageId': 'channel' });
  assert.deepEqual(watch.q, { docid: 'abcdefghijk', ei: 'EVENT', of: 'SECRET', len: '600', ver: '2',
    cpn: 'nativeplaybackid', el: 'detailpage', c: 'MWEB', cmt: '15', st: '5', et: '15', rt: '10', state: 'playing' });

  page.window.location.search = '?v=zzzzzzzzzzz';
  assert.equal(page.api.report('abcdefghijk', details([[15, 20, 1], [80, 90, 2]], { final: true })), true,
    'a last report works after the page moved on');
  await flush();
  assert.equal(page.requests.length, 3, 'announced once');
  assert.equal(page.requests[2].q.st, '15,80');
  assert.equal(page.requests[2].q.et, '20,90');
  assert.equal(page.requests[2].q.rate, '1,2');
  assert.equal(page.requests[2].q.cmt, '90');
  assert.equal(page.requests[2].q.final, '1');
  assert.ok(!/SECRET|nativeplaybackid|EVENT|https?:/.test(JSON.stringify(page.messages)), 'nothing private is logged');

  page = make();
  const web = (address) => {
    const request = new page.window.XMLHttpRequest();
    request.open('GET', address);
    return new URL(request.url, 'https://m.youtube.com').searchParams;
  };
  web('https://m.youtube.com/api/stats/playback?docid=abcdefghijk&ei=EVENT&cpn=webs-own');
  web('/api/stats/playback?docid=abcdefghijk&ei=OLD&cpn=older');
  const early = '/api/stats/watchtime?docid=abcdefghijk&cmt=0.7&st=0,0.2&et=0.1,0.7&muted=1,0&final=1';
  assert.equal(web(early).get('cmt'), '0.7', 'the web player\'s own until native has reported');
  page.api.report('abcdefghijk', details([[0, 10, 1]]));
  await flush();
  assert.deepEqual(page.requests.map((r) => [r.kind, r.q.cpn]), [['watchtime', 'webs-own']], 'one viewing, already announced');
  assert.deepEqual(Object.fromEntries(web(early)),
    { docid: 'abcdefghijk', cmt: '10', st: '10', et: '10', muted: '0', final: '1' }, 'progress is kept when the web player leaves');
  assert.equal(web('/api/stats/watchtime?docid=zzzzzzzzzzz&cmt=3').get('cmt'), '3', 'other videos are left alone');
  page.api.restore('abcdefghijk', 10, true, 1);
  assert.equal(web(early).get('cmt'), '0.7', 'the web player plays again');

  page = make((n) => (n === 2 ? 500 : 204));
  page.api.report('abcdefghijk', details([[0, 10, 1]]));
  await flush();
  page.api.report('abcdefghijk', details([[10, 20, 1]]));
  await flush();
  assert.equal(page.requests[2].q.st, '0,10', 'a failed report joins the next');

  page = make((n) => (n === 2 ? 500 : 204));
  page.api.report('abcdefghijk', details([[0, 10, 1]], { final: true }));
  await flush();
  assert.deepEqual(page.requests.map((r) => r.kind), ['playback', 'watchtime', 'watchtime'], 'the last is tried once more');
  page = make(() => 500);
  page.api.report('abcdefghijk', details([[0, 10, 1]], { final: true }));
  await flush();
  assert.equal(page.requests.length, 3, 'and only once');

  for (const host of ['example.com', 'youtube.com.example.com']) {
    page = make();
    page.responses.player = tracked('abcdefghijk', host);
    assert.equal(page.api.report('abcdefghijk', details([[0, 10, 1]])), false, 'only YouTube is told');
    assert.equal(page.requests.length, 0);
  }
}

console.log('native-player.js harness: all checks passed');
