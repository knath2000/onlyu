// Node harness for Onlyu/Scripts/tab-bar.js (docs/USERSCRIPTS.md §9).
// Run: node scripts/tests/tab-bar.test.mjs Onlyu/Scripts/tab-bar.js
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');

class El {
  constructor(tag, attrs = {}, children = []) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.className = String(attrs.class || '');
    this.children = [];
    this.parentElement = null;
    this.listeners = {};
    for (const c of children) this.appendChild(c);
  }
  appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = String(v); }
  getAttribute(name) { return name in this.attrs ? String(this.attrs[name]) : null; }
  setAttribute(name, value) { this.attrs[name] = String(value); if (name === 'class') this.className = String(value); }
  get textContent() { return (this._text || '') + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); }
  get src() { return this.attrs.src || ''; }
  get currentSrc() { return this.src; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  matches(sel) {
    for (const part of sel.split(',').map((s) => s.trim())) {
      const tokens = part.match(/(^[a-z0-9-]+)|(\.[a-z0-9_-]+)|(\[[a-z-]+(?:="[^"]*")?\])/gi) || [];
      if (tokens.join('') !== part.replace(/\s+/g, '')) continue;
      let ok = true;
      for (const t of tokens) {
        if (t.startsWith('.')) {
          if (!this.className.split(/\s+/).includes(t.slice(1))) ok = false;
        } else if (t.startsWith('[')) {
          const m = t.match(/^\[([a-z-]+)(?:="([^"]*)")?\]$/i);
          const val = this.getAttribute(m[1]);
          if (val === null || (m[2] !== undefined && val !== m[2])) ok = false;
        } else if (this.tagName !== t.toUpperCase()) ok = false;
      }
      if (ok) return true;
    }
    return false;
  }
  closest(sel) {
    for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n;
    return null;
  }
  querySelectorAll(sel) {
    const parts = sel.split(',').map((s) => s.trim());
    const out = [];
    const visit = (n) => {
      for (const child of n.children) {
        for (const part of parts) {
          const chain = part.split(/\s+/);
          if (chain.length === 1) {
            if (child.matches(chain[0])) { out.push(child); break; }
          } else {
            let cur = child;
            let pi = chain.length - 2;
            let target = child;
            if (child.matches(chain[chain.length - 1])) {
              let ancestor = child.parentElement;
              while (pi >= 0) {
                while (ancestor && !ancestor.matches(chain[pi])) ancestor = ancestor.parentElement;
                if (!ancestor) break;
                pi--;
                ancestor = ancestor.parentElement;
              }
              if (pi < 0) { out.push(target); break; }
            }
          }
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  click() {
    for (const fn of this.listeners.click || []) fn({ target: this });
    let n = this.parentElement;
    while (n) {
      for (const fn of n.listeners.click || []) fn({ target: this });
      n = n.parentElement;
    }
  }
}

function makeTab(cls, label, selected, loc) {
  const title = new El('span', {}, []);
  title.textContent = label;
  const img = cls === 'pivot-you' ? new El('img', { src: 'https://yt3.ggpht.com/avatar=s88' }) : null;
  const tab = new El('div', { role: 'tab', class: 'pivot-bar-item-tab ' + cls, 'aria-selected': selected ? 'true' : 'false' }, [img, title].filter(Boolean));
  const item = new El('ytm-pivot-bar-item-renderer', {}, [tab]);
  // Simulate YouTube's delegated click handler: clicking the tab selects it and updates URL.
  item.addEventListener('click', () => {
    for (const t of tabs) t.setAttribute('aria-selected', 'false');
    tab.setAttribute('aria-selected', 'true');
    const routes = { 'pivot-w2w': '/', 'pivot-shorts': '/shorts', 'pivot-subs': '/feed/subscriptions', 'pivot-you': '/feed/you' };
    loc.pathname = routes[cls];
  });
  tab.routeClass = cls;
  return { item, tab };
}

let tabs = [];
function makePage({ role = 'browse', hostname = 'm.youtube.com', pathname = '/', withBar = true, withApp = true, linkWorks = true, pageIdle } = {}) {
  const messages = [];
  const timers = [];
  const location = { hostname, pathname, search: '', href: 'https://' + hostname + pathname };
  tabs = [];
  const items = [];
  if (withBar) {
    for (const [cls, label, sel] of [
      ['pivot-w2w', 'Home', true],
      ['pivot-shorts', 'Shorts', false],
      ['pivot-subs', 'Subscriptions', false],
      ['pivot-you', 'You', false]
    ]) {
      const { item, tab } = makeTab(cls, label, sel, location);
      tabs.push(tab);
      items.push(item);
    }
  }
  const bar = new El('ytm-pivot-bar-renderer', { role: 'tablist', class: 'frosted-glass' }, items);
  const app = new El('ytm-app', {}, [bar]);
  const head = new El('head');
  const body = new El('body', {}, withApp ? [app] : []);
  const document = {
    documentElement: body,
    head,
    body,
    getElementById(id) {
      const all = [head, body];
      const stack = [...all];
      while (stack.length) {
        const n = stack.pop();
        if (n.attrs && n.attrs.id === id) return n;
        stack.push(...n.children);
      }
      return null;
    },
    createElement(tag) {
      const el = new El(tag);
      el.style = {};
      el.remove = () => { el.parentElement.children = el.parentElement.children.filter((c) => c !== el); };
      // Like YouTube's router: only a link inside its app element is followed in place.
      if (tag === 'a') {
        el.click = () => { if (linkWorks && el.closest('ytm-app')) location.pathname = el.getAttribute('href'); };
      }
      return el;
    },
    querySelector(sel) { return body.querySelector(sel) || head.querySelector(sel); },
    querySelectorAll(sel) { return body.querySelectorAll(sel); },
    addEventListener() {}
  };
  const win = {
    __onlyuRole: role,
    location,
    document,
    top: null,
    URL,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 1; },
    setInterval: () => 1,
    clearTimeout() {},
    clearInterval() {},
    addEventListener() {},
    MutationObserver: class { observe() {} disconnect() {} },
    webkit: { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } }
  };
  win.top = win;
  win.window = win;
  if (pageIdle) {
    win.__onlyuPage = pageIdle;
    win.setInterval = () => { throw new Error('setInterval used although page-idle is present'); };
  }
  vm.runInNewContext(code, win, { filename: 'tab-bar.js' });
  return {
    win, messages, timers, app, document, location, bar, tabs, items,
    states() { return messages.filter((m) => m.type === 'tabState'); },
    logs() { return messages.filter((m) => m.type === 'log').map((m) => m.message); }
  };
}

// 1. Browse role: hides YouTube's pivot bar, reports initial state + avatar, exposes API
{
  const page = makePage();
  const style = page.document.getElementById('onlyu-tabbar-style');
  assert.ok(style, 'hide style injected');
  assert.ok(/ytm-pivot-bar-renderer\s*\{\s*opacity:\s*0\s*!important;\s*pointer-events:\s*none\s*!important/.test(style.textContent));
  const initial = page.states().at(-1);
  assert.equal(initial.active, 'home');
  assert.equal(initial.avatarURL, 'https://yt3.ggpht.com/avatar=s88');
  assert.ok(page.messages.some((m) => m.type === 'scriptInstalled' && m.script === 'tab-bar' && m.version === '0.1.2'));
  assert.ok(page.win.__onlyuTabs && page.win.__onlyuTabs.version === '0.1.2');
  assert.equal(page.win.__onlyuTabs.role, 'browse');
}

// 2. Browse role: select(key) clicks YouTube's pivot tab and posts the new state
{
  const page = makePage();
  for (const [key, expected] of [['subscriptions', '/feed/subscriptions'], ['you', '/feed/you'], ['home', '/']]) {
    page.messages.length = 0;
    assert.equal(page.win.__onlyuTabs.select(key), true, 'select ' + key);
    assert.equal(page.location.pathname, expected, key + ' navigated through YouTube handler');
    const selected = page.tabs.filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.routeClass);
    assert.deepEqual(selected, [key === 'subscriptions' ? 'pivot-subs' : key === 'home' ? 'pivot-w2w' : 'pivot-you']);
    const last = page.states().at(-1);
    assert.equal(last.active, key, 'tabState reflects ' + key);
    assert.ok(page.logs().some((m) => m.includes('tab select ' + key)));
  }
  assert.equal(page.win.__onlyuTabs.select('subs'), true, 'subs alias accepted');
}

// 3. No pivot bar (Shorts): every tab is reached through a link inside YouTube's app
{
  for (const [key, expected] of [['home', '/'], ['subscriptions', '/feed/subscriptions'], ['you', '/feed/you']]) {
    const page = makePage({ pathname: '/shorts/abc', withBar: false });
    const before = page.app.children.length;
    assert.equal(page.win.__onlyuTabs.select(key), true, 'select ' + key);
    assert.equal(page.location.pathname, expected);
    const href = page.location.href;
    page.timers.filter((t) => t.ms === 1500).forEach((t) => t.fn());
    assert.equal(page.location.href, href, 'no page load once the link worked');
    assert.equal(page.app.children.length, before, 'the link is removed');
  }
  const stuck = makePage({ pathname: '/shorts/abc', withBar: false, linkWorks: false });
  assert.equal(stuck.win.__onlyuTabs.select('home'), true);
  stuck.timers.filter((t) => t.ms === 1500).forEach((t) => t.fn());
  assert.equal(stuck.location.href, '/', 'loads the page when the link does nothing');
  const same = makePage({ pathname: '/shorts/abc', withBar: false });
  assert.equal(same.win.__onlyuTabs.select('shorts'), true);
  assert.equal(same.location.pathname, '/shorts/abc', 'Shorts on Shorts stays put');
}

// 3b. Page not ready (no app element): returns false and logs a warning
{
  const page = makePage({ withBar: false, withApp: false });
  assert.equal(page.win.__onlyuTabs.select('shorts'), false);
  assert.ok(page.logs().some((m) => /pivot item not found/.test(m)));
  assert.equal(page.states().at(-1).active, 'home', 'falls back to route /');
}

// 4. Watch role: hides any pivot bar, does not report browse state, select is refused
{
  const page = makePage({ role: 'watch', pathname: '/watch', withBar: false });
  assert.ok(page.document.getElementById('onlyu-tabbar-style'));
  assert.equal(page.states().length, 0, 'no tabState from watch role');
  assert.equal(page.win.__onlyuTabs.select('home'), false);
  assert.equal(page.win.__onlyuTabs.role, 'watch');
}

// 5. Off-host / sub-frame: marker only, no DOM/search/select
{
  const page = makePage({ hostname: 'accounts.google.com', withBar: false });
  assert.equal(page.win.__onlyuTabs, undefined);
  assert.ok(page.messages.some((m) => m.type === 'scriptInstalled'));
}

// 6. The reconcile tick registers with page-idle.js when it is there
{
  const registered = [];
  const page = makePage({ pageIdle: { every: (fn, ms) => registered.push(ms) } });
  assert.deepEqual(registered, [500]);
  assert.ok(!page.logs().some((m) => /setup failed/.test(m)));
}

console.log('tab-bar.js harness: all checks passed');
process.exit(0);
