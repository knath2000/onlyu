// Play/pause intent regressions for Onlyu/Scripts/background.js (docs/USERSCRIPTS.md §2).
// Run: node scripts/tests/background-intent.test.mjs Onlyu/Scripts/background.js
// Every case gets its own page, so the real timing windows are waited out concurrently.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makePage() {
  const listeners = {};
  const fire = (type, event = {}) => {
    for (const fn of listeners[type] || []) fn({ type, ...event });
  };
  const video = {
    tagName: 'VIDEO', paused: false, ended: false, currentTime: 0, frozen: false, playCalls: 0,
    // As on the real page, resuming fires `play` and `playing`.
    play() {
      this.playCalls += 1;
      const resumed = this.paused;
      this.paused = false;
      if (resumed) setTimeout(() => { fire('play', { target: video }); fire('playing', { target: video }); }, 0);
      return Promise.resolve();
    },
    pause() { this.paused = true; setTimeout(() => fire('pause', { target: video }), 0); },
  };
  let tickedAt = Date.now();
  const clock = setInterval(() => {
    const now = Date.now();
    if (!video.paused && !video.frozen) video.currentTime += (now - tickedAt) / 1000;
    tickedAt = now;
  }, 25);
  clock.unref();
  class Document {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); }
    querySelector() { return video; }
  }
  const messages = [];
  const logs = () => messages.filter((m) => m.type === 'log').map((m) => m.message);
  const win = {
    webkit: { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } },
    Document, document: new Document(), URLSearchParams,
    location: { hostname: 'm.youtube.com', pathname: '/watch', search: '?v=VIDEO000001' },
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener() {},
  };
  win.window = win;
  win.top = win;
  vm.runInNewContext(code, win);
  // A fake element: `label` is its aria-label, `cls` a class selector it answers to.
  const element = ({ label, cls } = {}) => {
    const el = {
      tagName: 'BUTTON',
      getAttribute: (name) => (name === 'aria-label' ? label ?? null : null),
      closest(selector) {
        if (cls && selector.includes(cls)) return el;
        if (label && selector.trim() === '[aria-label]') return el;
        if (label && /aria-label\*="Play" i/.test(selector) && /play/i.test(label)) return el;
        return null;
      },
    };
    return el;
  };
  const tap = (target) => {
    for (const type of ['touchstart', 'pointerdown', 'click']) fire(type, { target });
  };
  const systemPause = () => { video.paused = true; fire('pause', { target: video }); };
  win.__onlyuBg.testLocation = win.location;
  return { window: win, bg: win.__onlyuBg, video, fire, tap, element, systemPause, logs };
}

function fullscreenPage() {
  const page = makePage();
  page.video.webkitDisplayingFullscreen = true;
  page.fire('webkitbeginfullscreen', { target: page.video });
  return page;
}

// A handoff that would pause the web video, as native-audio.js does when it yields.
function yieldingHandoff(window, video) {
  const left = { calls: 0 };
  window.__onlyuHandoff = {
    active: () => false,
    isPlaying: () => false,
    onLeaveForeground: () => { left.calls += 1; video.pause(); },
  };
  return left;
}

function pipPage() {
  const page = makePage();
  page.video.webkitPresentationMode = 'picture-in-picture';
  return page;
}

function leaveFullscreen({ video, fire }) {
  video.webkitDisplayingFullscreen = false;
  fire('webkitendfullscreen', { target: video });
}

const cases = {
  // 1. Labels that merely contain "play" are not the play/pause control.
  async 'autoplay toggle is not a pause'() {
    for (const label of ['Autoplay is on', 'Playlist', 'Playback speed', 'Play next in queue']) {
      const { bg, video, fire, tap, element } = makePage();
      tap(element({ label }));
      assert.equal(bg.isExplicitlyPaused(), false, label);
      assert.equal(bg.leaveForeground(), true, `${label}: background audio continues`);
      bg.enterForeground();
      fire('playing', { target: video });
      assert.equal(video.paused, false, `${label}: a rebuffer does not pause`);
    }
  },
  async 'real play/pause labels still count'() {
    for (const label of ['Pause', 'Pause video', 'Pause (k)', 'Pause keyboard shortcut k']) {
      const { bg, tap, element } = makePage();
      tap(element({ label }));
      assert.equal(bg.isExplicitlyPaused(), true, label);
      assert.equal(bg.leaveForeground(), false, label);
    }
    const { bg, tap, element } = makePage();
    tap(element({ label: 'Next video', cls: '.player-middle-controls button' }));
    assert.equal(bg.isExplicitlyPaused(), false, 'next video is not a pause');
  },
  // 2. Touching the video shortly before leaving is not a pause request.
  async 'tap on the video, then swipe home'() {
    const { bg, video, tap, element, systemPause } = makePage();
    tap(element());
    await sleep(500);
    systemPause();
    assert.equal(bg.leaveForeground(), true);
    assert.equal(bg.resume(), true);
    assert.equal(video.paused, false);
  },
  async 'a swipe that starts on the page is not a tap'() {
    const { bg, fire, element, systemPause } = makePage();
    const target = element();
    fire('touchstart', { target, touches: [{ clientX: 100, clientY: 700 }] });
    fire('touchend', { target, changedTouches: [{ clientX: 100, clientY: 400 }] });
    systemPause();
    assert.equal(bg.leaveForeground(), true);
  },
  async 'a tap whose click was cancelled still pauses'() {
    const { bg, fire, element, systemPause } = makePage();
    const target = element();
    fire('touchstart', { target, touches: [{ clientX: 100, clientY: 200 }] });
    fire('touchend', { target, changedTouches: [{ clientX: 102, clientY: 201 }] });
    systemPause();
    assert.equal(bg.leaveForeground(), false);
  },
  // 3. Play from the lock screen after leaving paused.
  async 'remote play survives returning to the app'() {
    const { bg, video, tap, element, systemPause } = makePage();
    tap(element({ label: 'Pause' }));
    systemPause();
    assert.equal(bg.leaveForeground(), false);
    assert.equal(bg.remotePlay(), true);
    await sleep(200);
    systemPause();
    bg.enterForeground();
    assert.equal(video.paused, false);
  },
  async 'remote play long after leaving gets stall recovery'() {
    const { bg, video } = makePage();
    bg.leaveForeground();
    bg.remotePause();
    await sleep(8300);
    video.frozen = true;
    bg.remotePlay();
    const calls = video.playCalls;
    await sleep(1500);
    assert.ok(video.playCalls > calls, 'stalled remote play is kicked');
  },
  // 4. The app-return pause can land just after enterForeground().
  async 'late return pause is undone once'() {
    const { bg, video, systemPause } = makePage();
    bg.leaveForeground();
    await sleep(3100);
    bg.enterForeground();
    await sleep(100);
    systemPause();
    assert.equal(video.paused, false, 'first late pause undone');
    systemPause();
    assert.equal(video.paused, true, 'only once');
  },
  async 'user pause right after returning sticks'() {
    const { bg, video, tap, element, systemPause } = makePage();
    bg.leaveForeground();
    bg.enterForeground();
    tap(element({ label: 'Pause' }));
    systemPause();
    assert.equal(video.paused, true);
  },
  async 'pause after the return grace sticks'() {
    const { bg, video, systemPause } = makePage();
    bg.leaveForeground();
    bg.enterForeground();
    await sleep(800);
    systemPause();
    assert.equal(video.paused, true);
  },
  // 5. Interruptions reported after WebKit has already paused.
  async 'interruption snapshot tolerates the earlier pause'() {
    const { bg, video, systemPause } = makePage();
    bg.leaveForeground();
    await sleep(3100);
    systemPause();
    assert.equal(bg.interruptionBegan(), true);
    assert.equal(bg.resumeAfterInterruption(), true);
    assert.equal(video.paused, false);
  },
  async 'interruption in PiP resumes, in either event order'() {
    for (const pauseFirst of [true, false]) {
      const { bg, video, systemPause } = makePage();
      video.webkitPresentationMode = 'picture-in-picture';
      bg.leaveForeground();
      await sleep(1100);
      if (pauseFirst) systemPause();
      assert.equal(bg.interruptionBegan(), true);
      if (!pauseFirst) systemPause();
      assert.equal(bg.resumeAfterInterruption(), true);
      assert.equal(video.paused, false);
    }
  },
  // Each video that starts in the background gets its own system-pause window.
  async 'next video in the background recovers from a system pause'() {
    const { bg, video, fire, systemPause } = makePage();
    bg.leaveForeground();
    await sleep(3100);
    video.ended = true; video.paused = true;
    fire('pause', { target: video }); fire('ended', { target: video });
    await sleep(50);
    video.ended = false; video.paused = false;
    fire('playing', { target: video });
    systemPause();
    assert.equal(video.paused, false, 'system pause undone');
    bg.remotePause();
    await sleep(400);
    assert.equal(video.paused, true, 'lock-screen pause respected');
  },
  // 5. Disconnected headphones pause playback and recovery leaves it paused.
  async 'headphones lost in the background stay paused'() {
    const { bg, video } = makePage();
    bg.leaveForeground();
    assert.equal(bg.routeLost(true), true);
    assert.equal(video.paused, true);
    assert.equal(bg.resume(), false);
    await sleep(700);
    assert.equal(video.paused, true, 'heal timer leaves it paused');
    assert.equal(bg.remotePlay(), true, 'lock-screen play still works');
  },
  async 'headphones lost while the app is leaving stay paused'() {
    const { bg, video } = makePage();
    assert.equal(bg.routeLost(true), true, 'native is away before the page has heard');
    bg.leaveForeground();
    bg.resume();
    await sleep(700);
    assert.equal(video.paused, true);
  },
  async 'headphones lost on screen pause without recording intent'() {
    const { bg, video } = makePage();
    assert.equal(bg.routeLost(false), true);
    assert.equal(video.paused, true);
    assert.equal(bg.isExplicitlyPaused(), false);
    await sleep(20);
    video.play();
    assert.equal(bg.leaveForeground(), true, 'resumed playback survives the next lock');
  },
  async 'play after the end replays from the start'() {
    for (const command of ['remotePlay', 'remoteToggle', 'remoteRestart']) {
      const { bg, video } = makePage();
      bg.leaveForeground();
      let time = 600;
      Object.defineProperty(video, 'currentTime', {
        get: () => time, set: (value) => { time = value; video.ended = false; },
      });
      video.paused = true;
      video.ended = true;
      assert.equal(bg[command](), true, command);
      assert.equal(video.paused, false, command);
      assert.ok(time < 1, `${command}: rewound`);
    }
  },
  async 'restart plays a paused video from the start'() {
    const { bg, video } = makePage();
    bg.leaveForeground();
    bg.remotePause();
    video.currentTime = 40;
    assert.equal(bg.remoteRestart(), true);
    assert.equal(video.paused, false);
    assert.ok(video.currentTime < 1);
    assert.equal(bg.isExplicitlyPaused(), false);
  },
  async 'the next video gets its own window after a skip'() {
    const { bg, video, fire, systemPause } = makePage();
    bg.leaveForeground();
    bg.remotePause();
    assert.equal(bg.expectNextVideo(), true);
    assert.equal(bg.isExplicitlyPaused(), false);
    await sleep(3200);
    video.paused = false;
    fire('playing', { target: video });
    bg.testLocation.search = '?v=VIDEO000002';
    fire('playing', { target: video });
    systemPause();
    await sleep(600);
    assert.equal(video.paused, false, 'the system pause on the new video is undone');
  },
  async 'closing PiP on the way out is not a user pause'() {
    const { bg, video, fire, window } = makePage();
    window.__onlyuFs = { isDroppingPiP: () => true };
    video.webkitPresentationMode = 'picture-in-picture';
    bg.prepareDeparture();
    video.paused = true;
    fire('pause', { target: video });
    assert.equal(bg.isExplicitlyPaused(), false);
    video.webkitPresentationMode = 'inline';
    assert.equal(bg.leaveForeground(), true, 'audio continues');
  },
  async 'PiP that replaced fullscreen leaves no fullscreen behind'() {
    const { bg, video, fire } = makePage();
    video.webkitDisplayingFullscreen = true;
    fire('webkitbeginfullscreen', { target: video });
    video.webkitDisplayingFullscreen = false;
    video.webkitPresentationMode = 'inline';
    video.paused = true;
    fire('pause', { target: video });
    assert.equal(bg.isExplicitlyPaused(), false);
  },
  async 'leaving is reported until the app is back'() {
    const { bg } = makePage();
    assert.equal(bg.isLeaving(), false);
    bg.prepareDeparture();
    assert.equal(bg.isLeaving(), true);
    bg.enterForeground();
    assert.equal(bg.isLeaving(), false);
  },
  async 'untagged cog and dimmed area are not a pause'() {
    for (const cls of ['.player-settings-icon', 'bottom-sheet-container']) {
      const { bg, tap, element, systemPause } = makePage();
      tap(element({ cls }));
      systemPause();
      assert.equal(bg.leaveForeground(), true, cls);
    }
  },
  async 'headphone loss and interruptions cancel the settings recovery'() {
    const { bg, window } = makePage();
    let cancels = 0;
    window.__onlyuFs = { cancelSettingsRecovery: () => { cancels += 1; } };
    bg.routeLost(false);
    assert.equal(cancels, 1);
    bg.interruptionBegan();
    assert.equal(cancels, 2);
  },
  async 'interruption never revives a user pause'() {
    const { bg } = makePage();
    bg.leaveForeground();
    bg.remotePause();
    await sleep(20);
    assert.equal(bg.interruptionBegan(), false);
    assert.equal(bg.resumeAfterInterruption(), false);
    const pip = makePage();
    pip.video.webkitPresentationMode = 'picture-in-picture';
    pip.bg.leaveForeground();
    await sleep(1100);
    pip.systemPause();
    await sleep(1600);
    assert.equal(pip.bg.interruptionBegan(), false, 'older PiP pause is the user\'s');
  },
  // PiP: a pause while the app is being left is the system's; a later one is the user's.
  async 'PiP: a system pause while leaving keeps audio going'() {
    const { bg, video, systemPause } = pipPage();
    bg.prepareDeparture();
    await sleep(1500);
    systemPause();
    assert.equal(bg.isExplicitlyPaused(), false);
    assert.equal(bg.leaveForeground(), true);
    await sleep(20);
    assert.equal(video.paused, false);
  },
  async 'PiP: a system pause just after leaving is undone'() {
    const { bg, video, systemPause } = pipPage();
    bg.prepareDeparture();
    bg.leaveForeground();
    await sleep(200);
    systemPause();
    assert.equal(bg.isExplicitlyPaused(), false);
    assert.equal(video.paused, false);
  },
  async 'PiP: a pause after leaving sticks'() {
    const { bg, video, systemPause } = pipPage();
    bg.prepareDeparture();
    bg.leaveForeground();
    await sleep(1100);
    systemPause();
    assert.equal(video.paused, true);
    assert.equal(bg.resume(), false);
    await sleep(600);
    assert.equal(video.paused, true);
  },
  async 'PiP: a pause right after a tap stays paused when leaving'() {
    const { bg, video, tap, element, systemPause } = pipPage();
    bg.prepareDeparture();
    tap(element());
    systemPause();
    assert.equal(bg.leaveForeground(), false);
    await sleep(600);
    assert.equal(video.paused, true);
  },
  async 'PiP: a pause while only inactive stays paused on return'() {
    const { bg, video, systemPause } = pipPage();
    bg.prepareDeparture();
    await sleep(500);
    systemPause();
    bg.enterForeground();
    await sleep(20);
    assert.equal(video.paused, true);
    assert.equal(bg.isExplicitlyPaused(), true);
  },
  // Fullscreen controls send no tap, so a pause there is only assumed to be the user's.
  async 'fullscreen Play works after a fullscreen pause'() {
    const page = fullscreenPage();
    const { bg, video, systemPause } = page;
    systemPause();
    video.play();
    await sleep(20);
    assert.equal(video.paused, false, 'in fullscreen');
    assert.equal(bg.isExplicitlyPaused(), false);
    systemPause();
    leaveFullscreen(page);
    video.play();
    await sleep(20);
    assert.equal(video.paused, false, 'after leaving fullscreen');
  },
  async 'fullscreen: a system pause while inactive resumes on return'() {
    const { bg, video, systemPause } = fullscreenPage();
    bg.prepareDeparture();
    systemPause();
    assert.equal(bg.isExplicitlyPaused(), false);
    bg.enterForeground();
    await sleep(20);
    assert.equal(video.paused, false);
  },
  async 'fullscreen: a system pause while inactive keeps audio going in the background'() {
    const { bg, video, systemPause } = fullscreenPage();
    bg.prepareDeparture();
    systemPause();
    assert.equal(bg.leaveForeground(), true);
    await sleep(20);
    assert.equal(video.paused, false);
  },
  async 'fullscreen: a system pause just after return is undone once'() {
    const { bg, video, systemPause } = fullscreenPage();
    bg.prepareDeparture();
    bg.enterForeground();
    await sleep(100);
    systemPause();
    await sleep(20);
    assert.equal(video.paused, false, 'first late pause undone');
    systemPause();
    await sleep(20);
    assert.equal(video.paused, true, 'only once');
  },
  async 'fullscreen: a pause long after going inactive sticks, and Play works'() {
    const { bg, video, systemPause } = fullscreenPage();
    bg.prepareDeparture();
    await sleep(1100);
    systemPause();
    bg.enterForeground();
    await sleep(20);
    assert.equal(video.paused, true);
    video.play();
    await sleep(20);
    assert.equal(video.paused, false);
  },
  async 'fullscreen: headphones lost while inactive stay paused on return'() {
    for (const systemFirst of [true, false]) {
      const { bg, video, systemPause } = fullscreenPage();
      bg.prepareDeparture();
      if (systemFirst) systemPause();
      bg.routeLost(false);
      await sleep(20);
      bg.enterForeground();
      await sleep(20);
      assert.equal(video.paused, true, `system pause first: ${systemFirst}`);
    }
  },
  async 'fullscreen: a lock-screen pause still refuses a stray playing'() {
    const { bg, video } = fullscreenPage();
    bg.remotePause();
    await sleep(20);
    video.play();
    await sleep(20);
    assert.equal(video.paused, true);
  },
  // A pause known to be the user's still gives way to fullscreen's Play, which sends no tap.
  async 'fullscreen Play works after an inline Pause tap'() {
    const page = makePage();
    const { bg, video, fire, tap, element, systemPause } = page;
    tap(element({ label: 'Pause' }));
    systemPause();
    assert.equal(bg.isExplicitlyPaused(), true);
    await sleep(1300);
    video.webkitDisplayingFullscreen = true;
    fire('webkitbeginfullscreen', { target: video });
    video.play();
    await sleep(20);
    assert.equal(video.paused, false, 'first Play');
    assert.equal(bg.isExplicitlyPaused(), false);
    systemPause();
    video.play();
    await sleep(20);
    assert.equal(video.paused, false, 'pause and Play again');
  },
  async 'fullscreen Play works after a lock-screen pause and return'() {
    const { bg, video } = fullscreenPage();
    bg.prepareDeparture();
    bg.leaveForeground();
    bg.remotePause();
    await sleep(20);
    bg.enterForeground();
    await sleep(1100);
    assert.equal(video.paused, true);
    video.play();
    await sleep(20);
    assert.equal(video.paused, false);
  },
  async 'fullscreen: a stray play in the background is still refused'() {
    const { bg, video } = fullscreenPage();
    bg.prepareDeparture();
    bg.leaveForeground();
    bg.remotePause();
    await sleep(1100);
    video.play();
    await sleep(20);
    assert.equal(video.paused, true);
  },
  // Which departures may skip WebKit's background pause (BackgroundPauseGuard).
  async 'skip the background pause while playing inline'() {
    const { bg } = makePage();
    assert.equal(bg.canSkipBackgroundPause(), false, 'not before departure');
    bg.prepareDeparture();
    assert.equal(bg.canSkipBackgroundPause(), true);
    bg.enterForeground();
    assert.equal(bg.canSkipBackgroundPause(), false, 'not after return');
  },
  async 'keep the background pause when the user paused'() {
    const { bg, tap, element, systemPause } = makePage();
    tap(element({ label: 'Pause' }));
    systemPause();
    bg.prepareDeparture();
    assert.equal(bg.canSkipBackgroundPause(), false);
  },
  async 'keep the background pause in PiP, fullscreen and native audio'() {
    const pip = makePage();
    pip.video.webkitPresentationMode = 'picture-in-picture';
    pip.bg.prepareDeparture();
    assert.equal(pip.bg.canSkipBackgroundPause(), false, 'PiP');
    const full = fullscreenPage();
    full.bg.prepareDeparture();
    assert.equal(full.bg.canSkipBackgroundPause(), false, 'fullscreen');
    const native = makePage();
    native.window.__onlyuHandoff = { active: () => true, isPlaying: () => true };
    native.bg.prepareDeparture();
    assert.equal(native.bg.canSkipBackgroundPause(), false, 'native audio');
  },
  async 'no gap is logged when the clock keeps moving'() {
    const { bg, logs } = makePage();
    bg.prepareDeparture();
    bg.leaveForeground();
    await sleep(3300);
    assert.ok(logs().some((m) => m.startsWith('no gap leaving (clock moved')), logs().join('|'));
  },
  async 'a pause while leaving is logged as a gap'() {
    const { bg, video, logs, systemPause } = makePage();
    bg.prepareDeparture();
    bg.leaveForeground();
    await sleep(200);
    video.frozen = true;
    systemPause();
    await sleep(600);
    video.frozen = false;
    await sleep(2500);
    assert.ok(logs().some((m) => /^audio gap leaving \d+ ms \(pause at \+\d+, playing at \+\d+, clock moved /.test(m)), logs().join('|'));
  },
  async 'a silent clock while not paused is logged as a gap'() {
    const { bg, video, logs } = makePage();
    bg.prepareDeparture();
    video.frozen = true;
    await sleep(3300);
    assert.ok(logs().some((m) => m.startsWith('audio gap leaving ') && m.includes('pause at -')), logs().join('|'));
  },
  // The web video keeps playing while locked: the page never yields to the native player.
  async 'keeping the web video does not hand off to native audio'() {
    const { bg, video, window, logs } = makePage();
    const left = yieldingHandoff(window, video);
    bg.prepareDeparture();
    bg.leaveForeground(true);
    await sleep(20);
    assert.equal(left.calls, 0);
    assert.equal(video.paused, false);
    assert.ok(logs().includes('web video keeps playing; native handoff not used'), logs().join('|'));
  },
  async 'leaving without the guard still hands off'() {
    const { bg, video, window } = makePage();
    const left = yieldingHandoff(window, video);
    bg.prepareDeparture();
    bg.leaveForeground(false);
    assert.equal(left.calls, 1);
  },
  async 'keeping the web video: a lock-screen pause sticks through return'() {
    const { bg, video } = makePage();
    bg.prepareDeparture();
    bg.leaveForeground(true);
    bg.remotePause();
    await sleep(600);
    bg.enterForeground();
    await sleep(20);
    assert.equal(video.paused, true);
    assert.equal(bg.isExplicitlyPaused(), true);
  },
  async 'a gap on return is logged as returning'() {
    const { bg, video, logs } = makePage();
    bg.prepareDeparture();
    bg.leaveForeground(true);
    await sleep(100);
    bg.enterForeground();
    video.frozen = true;
    await sleep(600);
    video.frozen = false;
    await sleep(2600);
    assert.ok(logs().some((m) => /^audio gap returning \d+ ms /.test(m)), logs().join('|'));
  },
  async 'an early return logs no gap result'() {
    const { bg, logs } = makePage();
    bg.prepareDeparture();
    bg.enterForeground();
    await sleep(3300);
    assert.ok(!logs().some((m) => m.startsWith('no gap') || m.startsWith('audio gap')));
  },
};

const results = await Promise.allSettled(Object.values(cases).map((run) => run()));
const failed = Object.keys(cases).filter((_, i) => results[i].status === 'rejected');
for (const name of failed) {
  console.error(`FAIL ${name}: ${results[Object.keys(cases).indexOf(name)].reason.message.split('\n')[0]}`);
}
if (failed.length) process.exit(1);
console.log('background.js intent harness: all checks passed');
process.exit(0);
