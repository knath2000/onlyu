// Node harness for Onlyu/Scripts/top-bar.js (docs/USERSCRIPTS.md §8d).
// Run: node scripts/tests/top-bar.test.mjs Onlyu/Scripts/top-bar.js
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');

function makeHeader(mode = 'browse') {
  const classes = new Set(['sticky-player']);
  const header = {
    mode,
    observers: new Set(),
    classList: { contains: (name) => classes.has(name) },
    querySelector: (sel) => {
      assert.equal(sel, '[data-mode]');
      return { getAttribute: () => header.mode };
    },
    // Like the page: a change reaches whoever observes this element.
    changed() { for (const fn of [...header.observers]) fn([]); },
    slide(away) {
      classes.delete(away ? 'in' : 'out');
      classes.add(away ? 'out' : 'in');
      header.changed();
    },
    setMode(next) { header.mode = next; header.changed(); }
  };
  return header;
}

function makePage({ hostname = 'm.youtube.com', role = 'browse', header = makeHeader(), pageIdle } = {}) {
  const messages = [];
  const timers = [];
  const page = { header, messages, timers };
  const win = {
    __onlyuRole: role,
    location: { hostname },
    document: {
      getElementById: (id) => (id === 'header-bar' ? page.header : null),
      addEventListener() {}
    },
    setInterval: (fn, ms) => timers.push({ fn, ms }),
    MutationObserver: class {
      constructor(fn) { this.fn = fn; }
      observe(target, options) {
        assert.ok(options.attributeFilter.includes('class') && options.attributeFilter.includes('data-mode'));
        assert.equal(options.subtree, true, 'data-mode is on a child of the header');
        this.target = target;
        target.observers.add(this.fn);
      }
      disconnect() { this.target.observers.delete(this.fn); }
    },
    webkit: { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } }
  };
  win.window = win;
  if (pageIdle) { win.__onlyuPage = pageIdle; }
  page.run = () => vm.runInNewContext(code, win, { filename: 'top-bar.js' });
  page.run();
  page.win = win;
  page.states = () => messages.filter((m) => m.type === 'topBar').map((m) => [m.visible, m.mode]);
  page.tick = () => timers.forEach((t) => t.fn());
  return page;
}

// 1. Reports the header at load, then only when it slides or changes mode
{
  const page = makePage();
  assert.deepEqual(page.states(), [[true, 'browse']]);
  page.header.slide(true);
  page.header.changed();
  page.tick();
  assert.deepEqual(page.states().slice(1), [[false, 'browse']], 'one message per change');
  page.header.slide(false);
  page.header.setMode('searching');
  page.header.setMode('shorts');
  assert.deepEqual(page.states().slice(2), [[true, 'browse'], [true, 'searching'], [true, 'shorts']]);
}

// 2. A header that arrives late, or is replaced, is followed; the old one is let go
{
  const page = makePage({ header: null });
  assert.deepEqual(page.states(), [[true, '']], 'no header keeps the solid color');
  const first = page.header = makeHeader();
  page.tick();
  assert.deepEqual(page.states().at(-1), [true, 'browse']);
  const second = page.header = makeHeader();
  page.tick();
  assert.equal(first.observers.size, 0);
  second.slide(true);
  assert.deepEqual(page.states().at(-1), [false, 'browse']);
}

// 3. Only the browse role on YouTube acts
for (const options of [{ role: 'watch' }, { hostname: 'accounts.google.com' }, { hostname: 'notyoutube.com' }]) {
  const page = makePage(options);
  assert.equal(page.states().length, 0, JSON.stringify(options));
  assert.equal(page.timers.length, 0);
  assert.ok(page.messages.some((m) => m.type === 'scriptInstalled' && m.script === 'top-bar' && m.version === '0.1.0'));
}

// 4. Running twice does nothing more; the timer rests with page-idle.js
{
  const page = makePage();
  const count = page.messages.length;
  page.run();
  assert.equal(page.messages.length, count);
  const registered = [];
  const idle = makePage({ pageIdle: { every: (fn, ms) => registered.push(ms) } });
  assert.deepEqual(registered, [1000]);
  assert.equal(idle.timers.length, 0);
}

console.log('top-bar.js harness: all checks passed');
