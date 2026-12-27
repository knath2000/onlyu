// Node harness for Onlyu/Scripts/watch-lifecycle.js.
// Run: node scripts/tests/watch-lifecycle.test.mjs Onlyu/Scripts/watch-lifecycle.js
// Focus: SPA router readiness, retained-page navigation, readiness stages, one-shot autoplay,
// hidden-view silence, attach-after-hard-load, hard-navigation fallback and passive roles.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makePage({ role = 'watch', pathname = '/', search = '', hostname = 'm.youtube.com' } = {}) {
  const messages = [];
  const anchorClicks = [];
  const locationAssignments = [];
  const docListeners = {};
  const winListeners = {};
  const state = {
    player: null,
    video: null,
    dataId: '',
    chrome: false,
    controls: false,
  };
  let frameCallback = null;

  const player = {
    getVideoData() { return { video_id: state.dataId }; },
    querySelector(selector) { return /video/.test(selector) ? state.video : null; },
    playVideo() { playerCalls.playVideo += 1; },
    pauseVideo() { playerCalls.pauseVideo += 1; },
    seekTo(t, allowSeekAhead) { playerCalls.seekTo.push([t, allowSeekAhead]); },
  };
  const playerCalls = { playVideo: 0, pauseVideo: 0, seekTo: [] };

  const video = {
    tagName: 'VIDEO',
    paused: true,
    ended: false,
    currentTime: 0,
    readyState: 4,
    pauseCount: 0,
    playCount: 0,
    pause() { this.paused = true; this.pauseCount += 1; },
    play() { this.paused = false; this.playCount += 1; },
    requestVideoFrameCallback(cb) { frameCallback = cb; return 1; },
  };
  const closest = (target, selector) => {
    if (/_preview|shorts|reel|#player-container-id:not/.test(selector)) return null;
    if (/movie_player/.test(selector) && target === state.video) return state.player ? player : null;
    return null;
  };
  player.closest = (selector) => closest(player, selector);
  video.closest = (selector) => closest(video, selector);

  const location = {
    hostname, pathname, search,
    origin: 'https://' + hostname,
    get href() { return this.origin + this.pathname + this.search; },
    set href(value) { locationAssignments.push(String(value)); },
  };

  const document = {
    readyState: 'complete',
    body: {
      appendChild() {},
      removeChild() {},
    },
    querySelectorAll(selector) {
      if (/movie_player/.test(selector)) return state.player ? [player] : [];
      return [];
    },
    querySelector(selector) {
      if (selector === '#player-control-container') return { children: { length: state.controls ? 1 : 0 } };
      if (selector === 'ytm-app') return { children: { length: 0 } };
      if (!state.chrome) return null;
      if (/ytm-watch|ytd-watch-flexy/.test(selector)) return {};
      if (/slim-video-metadata|video-title| h1|#title/.test(selector)) return {};
      return null;
    },
    createElement(tag) {
      const anchor = {
        tagName: 'A',
        style: { cssText: '' },
        parentNode: null,
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k] ?? null; },
        click() { anchorClicks.push(this.attrs.href); },
        remove() {},
      };
      return anchor;
    },
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
  };

  const win = {
    __onlyuRole: role,
    __onlyuWatchPerf: true,
    location,
    document,
    URLSearchParams,
    performance: { now: () => Date.now() },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
    webkit: { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } },
  };
  win.top = win;
  win.window = win;

  vm.runInNewContext(code, win, { filename: 'watch-lifecycle.js' });

  function fire(target, type, event = {}) {
    const listeners = target === document ? docListeners : winListeners;
    for (const fn of listeners[type] || []) fn({ type, ...event });
  }

  return {
    win, messages, anchorClicks, locationAssignments, state, player, video, playerCalls,
    doc: {
      fire: (type, event) => fire(document, type, event),
      setRoute(pathname, search) { location.pathname = pathname; location.search = search; },
    },
    fireWindow: (type, event) => fire(win, type, event),
    stage(stageName, token) {
      return messages.find((m) => m.type === 'watchStage' && m.stage === stageName && (!token || m.token === token));
    },
    stages(token) {
      return messages.filter((m) => m.type === 'watchStage' && m.token === token).map((m) => m.stage);
    },
    fireMedia(type, target = video, extra = {}) { fire(document, type, { target, ...extra }); },
    frame() { if (frameCallback) { const cb = frameCallback; frameCallback = null; cb(0); } },
    logMessages() { return messages.filter((m) => m.type === 'log').map((m) => m.message); },
  };
}

// 1. Initial shell + warm page (home route) is SPA-ready after YouTube's initial route event.
{
  const page = makePage({ role: 'watch', pathname: '/', search: '' });
  assert.ok(page.win.__onlyuWatch, 'watch API exposed');
  assert.equal(typeof page.win.__onlyuWatch.navigate, 'function');
  assert.equal(typeof page.win.__onlyuWatch.attach, 'function');
  assert.equal(typeof page.win.__onlyuWatch.suspend, 'function');
  assert.ok(page.messages.some((m) => m.type === 'scriptInstalled' && m.script === 'watch-lifecycle'));
  page.doc.fire('yt-navigate-finish');
  assert.equal(page.messages.filter((m) => m.type === 'watchShell' && m.state === 'ready').length, 1, 'shell ready reported');
  assert.equal(page.messages.filter((m) => m.type === 'watchShell' && m.state === 'router').length, 1, 'router-ready signal reported');
  assert.equal(page.win.__onlyuWatch.state().spaReady, true);
  assert.equal(page.win.__onlyuWatch.state().routerReady, true);
  assert.ok(page.logMessages().some((m) => m === 'perf router-ready document'), 'router-ready perf event emitted');
}

// 2. Navigate on the retained page: synthetic /watch anchor, no reload. Route/UI/playing/frame
//    stages all echo the request token; autoplay is nudged and stops once playback starts.
{
  const page = makePage({ role: 'watch', pathname: '/', search: '' });
  page.doc.fire('yt-navigate-finish'); // initial shell
  assert.equal(page.win.__onlyuWatch.navigate('NEWVIDEO123', 'tok-1'), true);
  assert.deepEqual(page.anchorClicks, ['/watch?v=NEWVIDEO123'], 'SPA anchor used instead of location assignment');
  assert.equal(page.locationAssignments.length, 0, 'no hard navigation while SPA is pending');

  // YouTube's SPA router finishes and mounts the watch page. Player data can still carry the
  // previous video id for a few frames; readiness/autoplay must keep polling, not give up.
  page.doc.setRoute('/watch', '?v=NEWVIDEO123');
  page.state.player = page.player;
  page.state.video = page.video;
  page.state.dataId = 'OLDVIDEO999';
  page.state.chrome = true;
  page.doc.fire('yt-navigate-finish');
  await sleep(150);
  const routeStage = page.stage('route', 'tok-1');
  assert.ok(routeStage, 'route stage reported');
  assert.equal(routeStage.videoId, 'NEWVIDEO123');
  assert.equal(page.stage('ui', 'tok-1'), undefined, 'stale player data does not mark UI ready');
  assert.equal(page.playerCalls.playVideo, 0, 'stale player is not nudged');
  page.state.dataId = 'NEWVIDEO123';
  await sleep(220);
  assert.ok(page.stage('ui', 'tok-1'), 'ui stage reported after player + watch chrome');
  assert.ok(page.messages.some((m) => m.type === 'watchRoute' && m.videoId === 'NEWVIDEO123'), 'route id reported to native');
  assert.ok(page.playerCalls.playVideo >= 1, 'autoplay nudged the player once player data caught up');

  // Playback starts, then the first video frame callback arrives.
  page.video.paused = false;
  page.video.currentTime = 0.1;
  page.fireMedia('playing');
  assert.ok(page.stage('playing', 'tok-1'), 'playing stage reported');
  const nudgesAtPlay = page.playerCalls.playVideo;
  page.frame();
  assert.ok(page.stage('frame', 'tok-1'), 'first-frame stage reported');
  await sleep(350);
  assert.equal(page.playerCalls.playVideo, nudgesAtPlay, 'autoplay attempts stop after playback starts');
  const stages = page.stages('tok-1');
  assert.ok(stages.indexOf('route') < stages.indexOf('ui'), 'route before ui');
  assert.ok(stages.indexOf('ui') < stages.indexOf('playing') || page.stage('playing', 'tok-1'), 'ui/playing both reported');
  assert.ok(stages.indexOf('playing') < stages.indexOf('frame'), 'playing before frame');
}

// 3. Replay of the current video seeks to 0 and plays without clicking an anchor.
{
  const page = makePage({ role: 'watch', pathname: '/watch', search: '?v=SAMEVIDEO12' });
  page.doc.fire('yt-navigate-finish');
  page.state.player = page.player;
  page.state.video = page.video;
  page.state.dataId = 'SAMEVIDEO12';
  page.state.chrome = true;
  page.video.currentTime = 42;
  page.video.paused = true;
  page.doc.fire('yt-navigate-finish'); // initial route
  assert.equal(page.win.__onlyuWatch.navigate('SAMEVIDEO12', 'tok-replay'), true);
  assert.equal(page.anchorClicks.length, 0, 'same video does not navigate');
  assert.deepEqual(page.playerCalls.seekTo[0], [0, true], 'replay seeks to the start');
  assert.ok(page.playerCalls.playVideo >= 1, 'replay plays the video');
  // Start playback so readiness can complete, then fire the first frame.
  page.video.paused = false;
  page.video.currentTime = 0;
  page.fireMedia('playing');
  await sleep(130);
  page.frame();
  assert.ok(page.stage('ui', 'tok-replay'));
  assert.ok(page.stage('playing', 'tok-replay'));
  assert.ok(page.stage('frame', 'tok-replay'));
}

// 4. Suspend makes a dismissed retained page silent: pause now and refuse any later play()
//    while hidden; navigate clears the hidden state.
{
  const page = makePage({ role: 'watch', pathname: '/watch', search: '?v=HIDDENVID12' });
  page.doc.fire('yt-navigate-finish');
  page.state.player = page.player;
  page.state.video = page.video;
  page.state.dataId = 'HIDDENVID12';
  page.video.paused = false;
  const beforePause = page.playerCalls.pauseVideo;
  let cancels = 0;
  page.win.__onlyuFs = { cancelSettingsRecovery: () => { cancels += 1; } };
  assert.equal(page.win.__onlyuWatch.suspend(), true);
  assert.equal(cancels, 1, 'suspend cancels the settings recovery');
  assert.ok(page.playerCalls.pauseVideo > beforePause, 'suspend pauses the player');
  assert.equal(page.video.pauseCount > 0, true, 'suspend pauses the video');
  page.video.paused = false;
  page.fireMedia('play');
  assert.equal(page.video.paused, true, 'hidden page refuses playback');
  assert.equal(page.win.__onlyuWatch.state().hidden, true);

  page.video.paused = true;
  assert.equal(page.win.__onlyuWatch.navigate('NEXTVIDEO12', 'tok-next'), true);
  assert.equal(page.win.__onlyuWatch.state().hidden, false, 'navigation leaves suspended state');
}

// 5. Attach after a native hard load: no navigation anchor, autoplay/readiness armed on the
//    route already loaded.
{
  const page = makePage({ role: 'watch', pathname: '/watch', search: '?v=ATTACHED123' });
  page.state.player = page.player;
  page.state.video = page.video;
  page.state.dataId = 'ATTACHED123';
  page.state.chrome = true;
  page.doc.fire('yt-navigate-finish');
  assert.equal(page.win.__onlyuWatch.attach('ATTACHED123', 'tok-attach'), true);
  assert.equal(page.anchorClicks.length, 0, 'attach does not navigate');
  assert.ok(page.stage('route', 'tok-attach'), 'attach reports route stage');
  assert.ok(page.playerCalls.playVideo >= 1, 'attach arms autoplay');
  page.video.paused = false;
  page.fireMedia('playing');
  await sleep(140);
  page.frame();
  assert.ok(page.stage('ui', 'tok-attach'));
  assert.ok(page.stage('playing', 'tok-attach'));
  assert.ok(page.stage('frame', 'tok-attach'));
}

// 6. Invalid ids are refused without touching navigation; non-watch roles get only the marker.
{
  const page = makePage({ role: 'watch', pathname: '/', search: '' });
  assert.equal(page.win.__onlyuWatch.navigate('bad id!', 'tok-bad'), false);
  assert.equal(page.anchorClicks.length, 0);

  const browse = makePage({ role: 'browse', pathname: '/', search: '' });
  assert.equal(browse.win.__onlyuWatch, undefined, 'browse role has no watch lifecycle API');
  assert.ok(browse.messages.some((m) => m.type === 'scriptInstalled' && m.script === 'watch-lifecycle'));
  const sub = makePage({ role: 'watch', hostname: 'accounts.google.com' });
  assert.equal(sub.win.__onlyuWatch, undefined, 'other hosts are passive');
  assert.ok(sub.messages.some((m) => m.type === 'scriptInstalled'));
}

// 7. Hard-navigation fallback when YouTube's SPA router ignores the synthetic click.
{
  const page = makePage({ role: 'watch', pathname: '/', search: '' });
  page.doc.fire('yt-navigate-finish');
  assert.equal(page.win.__onlyuWatch.navigate('FALLBACK123', 'tok-fallback'), true);
  await sleep(2800);
  assert.ok(page.locationAssignments.includes('/watch?v=FALLBACK123'), 'falls back to a hard navigation');
  assert.ok(page.stage('fallback-hard', 'tok-fallback'), 'fallback stage reported');
}

// 8. Settle vs router-ready: the 900 ms initial settle marks the shell ready but does NOT
//    emit router-ready; a later real router event emits the separate `router` signal anyway.
{
  const page = makePage({ role: 'watch', pathname: '/', search: '' });
  await sleep(1000);
  assert.equal(page.messages.filter((m) => m.type === 'watchShell' && m.state === 'ready').length, 1, 'settle fallback reports ready');
  assert.equal(page.win.__onlyuWatch.state().spaReady, true);
  assert.equal(page.win.__onlyuWatch.state().routerReady, false, 'settle timer is not router-ready');
  assert.equal(page.messages.filter((m) => m.type === 'watchShell' && m.state === 'router').length, 0, 'no router signal before a router event');

  page.doc.fire('yt-page-data-updated');
  assert.equal(page.messages.filter((m) => m.type === 'watchShell' && m.state === 'ready').length, 1, 'ready not repeated');
  assert.equal(page.messages.filter((m) => m.type === 'watchShell' && m.state === 'router').length, 1, 'router signal emitted after settle');
  const routerMsg = page.messages.find((m) => m.type === 'watchShell' && m.state === 'router');
  assert.equal(routerMsg.reason, 'page-data');
  assert.equal(routerMsg.href, 'https://m.youtube.com/');
  assert.equal(page.win.__onlyuWatch.state().routerReady, true);
  assert.ok(page.logMessages().some((m) => m === 'perf router-ready page-data'), 'router-ready perf event emitted');

  // A second router event does not spam the signal.
  page.doc.fire('yt-navigate-finish');
  assert.equal(page.messages.filter((m) => m.type === 'watchShell' && m.state === 'router').length, 1, 'router signal emitted once');
}

// 8b. m.youtube.com fires `state-navigateend` on window, not the yt-* events. On the prewarmed
//     home page it proves the router is up; on a watch page it changes nothing.
{
  const shells = (page, state) => page.messages.filter((m) => m.type === 'watchShell' && m.state === state);
  const home = makePage({ role: 'watch', pathname: '/', search: '' });
  home.fireWindow('state-navigateend');
  assert.equal(shells(home, 'ready').length, 1, 'state-navigateend reports ready');
  assert.equal(shells(home, 'router').length, 1, 'state-navigateend reports router');
  assert.equal(shells(home, 'router')[0].reason, 'state-navigateend');
  assert.equal(shells(home, 'router')[0].href, 'https://m.youtube.com/');
  home.fireWindow('state-navigateend');
  home.doc.fire('yt-navigate-finish');
  assert.equal(shells(home, 'ready').length, 1, 'ready not repeated');
  assert.equal(shells(home, 'router').length, 1, 'router not repeated');

  const watch = makePage({ role: 'watch', pathname: '/watch', search: '?v=DIRECTVID12' });
  watch.fireWindow('state-navigateend');
  assert.equal(shells(watch, 'router').length, 0, 'a watch page sends no router signal for it');
  assert.equal(watch.win.__onlyuWatch.state().routerReady, false);
}

// 9. SPA navigation that updates the URL without firing yt-navigate-finish / yt-page-data-updated
//    still emits route, ui, playing, and frame promptly (does not stall until the 6s native cap).
{
  const page = makePage({ role: 'watch', pathname: '/watch', search: '?v=OLDVIDEO123' });
  page.state.player = page.player;
  page.state.video = page.video;
  page.state.dataId = 'OLDVIDEO123';
  page.state.chrome = true;
  page.doc.fire('yt-navigate-finish');
  assert.equal(page.win.__onlyuWatch.navigate('NEWVIDEO456', 'tok-silent'), true);
  assert.equal(page.anchorClicks.length, 1, 'synthetic anchor clicked');
  // Simulate m.youtube.com updating the URL via pushState without any router event.
  page.doc.setRoute('/watch', '?v=NEWVIDEO456');
  page.state.dataId = 'NEWVIDEO456';
  await sleep(160);
  assert.ok(page.stage('route', 'tok-silent'), 'route emitted via polling without router event');
  assert.ok(page.stage('ui', 'tok-silent'), 'ui emitted via polling without router event');
  page.video.paused = false;
  page.fireMedia('playing');
  await sleep(80);
  page.frame();
  assert.ok(page.stage('playing', 'tok-silent'), 'playing emitted');
  assert.ok(page.stage('frame', 'tok-silent'), 'frame emitted');
}

// 10. A queue advance has no loading cover, so its audio is not gated. Covered opens still are.
{
  const page = makePage({ pathname: '/watch', search: '?v=OLDVIDEO123' });
  const calls = [];
  page.win.__onlyuAudioGate = { begin: (t) => calls.push('begin ' + t), open: () => calls.push('open') };
  page.win.__onlyuWatch.navigate('NEWVIDEO456', 't1', true);
  page.win.__onlyuWatch.navigate('NEWVIDEO789', 't2');
  page.doc.setRoute('/watch', '?v=NEWVIDEO789');
  page.win.__onlyuWatch.attach('NEWVIDEO789', 't3', true);
  assert.deepEqual(calls, ['open', 'begin t2', 'open']);
}

// 11-14 cover a full load where only the player part of the page started. They share nothing,
// so they wait out their timers together.
function loadedPage(id) {
  const page = makePage({ pathname: '/watch', search: '?v=' + id });
  page.state.player = page.player;
  page.state.video = page.video;
  page.state.dataId = id;
  page.video.paused = false;
  return page;
}
const stalls = (page, token) => page.stages(token).filter((s) => s === 'boot-stalled').length;

await Promise.all([
  // 11. Player playing but no app: the time fallback must not reveal; one stall report.
  (async () => {
    const page = loadedPage('STALLED1234');
    page.win.__onlyuWatch.attach('STALLED1234', 'tok-stall');
    await sleep(1600);
    assert.equal(page.stage('ui', 'tok-stall'), undefined, 'half-built page is not reported ready');
    assert.equal(stalls(page, 'tok-stall'), 0, 'not stalled yet');
    await sleep(1800);
    assert.equal(stalls(page, 'tok-stall'), 1, 'stall reported at about 3 s');
    await sleep(500);
    assert.equal(stalls(page, 'tok-stall'), 1, 'stall reported once');
    assert.equal(page.stage('ui', 'tok-stall'), undefined);
    const warning = page.messages.find((m) => m.type === 'log' && m.level === 'warn' && /boot stalled/.test(m.message));
    assert.ok(warning, 'stall is logged');
    assert.match(warning.message, /readyState=complete routerReady=false ytm-app=0 appScript=/);
    assert.doesNotMatch(warning.message, /https?:|STALLED1234/, 'no URLs or ids');
  })(),
  // 12. The app part arrives late but before 3 s (here: only its player controls).
  (async () => {
    const page = loadedPage('LATEAPP1234');
    page.win.__onlyuWatch.attach('LATEAPP1234', 'tok-late');
    await sleep(1600);
    assert.equal(page.stage('ui', 'tok-late'), undefined);
    page.state.controls = true;
    await sleep(1800);
    assert.ok(page.stage('ui', 'tok-late'), 'ui once the app is there');
    assert.equal(stalls(page, 'tok-late'), 0, 'no stall');
  })(),
  // 13. Changed title markup, but the router is up: the time fallback still reveals.
  (async () => {
    const page = loadedPage('MARKUP12345');
    page.doc.fire('yt-navigate-finish');
    page.win.__onlyuWatch.attach('MARKUP12345', 'tok-markup');
    await sleep(1500);
    assert.ok(page.stage('ui', 'tok-markup'), 'ui through the fallback');
    await sleep(1900);
    assert.equal(stalls(page, 'tok-markup'), 0);
  })(),
  // 14. A retained-page navigation is never reported as a stalled load.
  (async () => {
    const page = loadedPage('RETAINED123');
    page.win.__onlyuWatch.navigate('NEXTVIDEO34', 'tok-retained');
    page.doc.setRoute('/watch', '?v=NEXTVIDEO34');
    page.state.dataId = 'NEXTVIDEO34';
    await sleep(3400);
    assert.equal(stalls(page, 'tok-retained'), 0);
  })(),
]);

console.log('watch-lifecycle.js harness: all checks passed');
