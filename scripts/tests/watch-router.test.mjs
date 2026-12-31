// Node harness for Onlyu/Scripts/watch-router.js (docs/USERSCRIPTS.md §8).
// Run: node scripts/tests/watch-router.test.mjs Onlyu/Scripts/watch-router.js
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = fs.readFileSync(process.argv[2], 'utf8');

class Node {
  constructor(tag, attrs = {}, children = []) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
    this.className = attrs.class || '';
    this.children = children;
    this.parentElement = null;
    for (const c of children) c.parentElement = this;
  }
  getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }
  matches(selector) {
    for (const part of selector.split(',').map((s) => s.trim())) {
      if (part.startsWith('.')) { if (this.className.split(/\s+/).includes(part.slice(1))) return true; continue; }
      const m = part.match(/^([a-z0-9-]+)?\[([a-z-]+)(?:(\*?)="([^"]*)")?\]$/i);
      if (m) {
        if (m[1] && this.tagName !== m[1].toUpperCase()) continue;
        const val = this.getAttribute(m[2]);
        if (val === null) continue;
        if (m[4] === undefined || (m[3] ? val.includes(m[4]) : val === m[4])) return true;
        continue;
      }
      if (this.tagName === part.toUpperCase()) return true;
    }
    return false;
  }
  closest(selector) {
    for (let n = this; n; n = n.parentElement) if (n.matches(selector)) return n;
    return null;
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
}

function makePage({ hostname = 'm.youtube.com', pathname = '/', search = '', role = 'browse', target = new Node('div') } = {}) {
  const messages = [];
  const listeners = {};
  const document = {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    dispatchClick(t) { for (const fn of listeners.click || []) fn({ type: 'click', target: t, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, stopImmediatePropagation() { this.immediate = true; } }); },
  };
  const win = {
    __onlyuRole: role,
    location: { hostname, pathname, search, href: 'https://' + hostname + pathname + search },
    document,
    top: null,
    webkit: { messageHandlers: { onlyu: { postMessage: (m) => messages.push(m) } } },
    URL,
  };
  win.top = win;
  win.window = win;
  vm.runInNewContext(code, win, { filename: 'watch-router.js' });
  return {
    win, messages,
    logs() { return messages.filter((m) => m.type === 'log').map((m) => m.message); },
    click(t) {
      const event = { type: 'click', target: t, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, stopImmediatePropagation() { this.immediate = true; } };
      for (const fn of listeners.click || []) fn(event);
      return event;
    },
  };
}

// 1. Browse role: /watch anchor tap is swallowed and posted as openWatch
{
  const thumb = new Node('img', { src: 'https://i.ytimg.com/vi/abc123DEF45/hqdefault.jpg' });
  const title = new Node('h3', { class: 'video-title' });
  title.textContent = '  A   useful\n title  ';
  title.getAttribute = () => null;
  const link = new Node('a', { href: '/watch?v=abc123DEF45&pp=xyz' }, [new Node('div'), thumb, title]);
  const page = makePage({ role: 'browse', target: link });
  const ev = page.click(link.children[0]);
  assert.equal(ev.defaultPrevented, true, 'tap swallowed');
  assert.equal(ev.immediate, true, 'propagation stopped before YouTube handlers');
  const msg = page.messages.find((m) => m.type === 'openWatch');
  assert.equal(msg.videoId, 'abc123DEF45');
  assert.equal(msg.href, '/watch?v=abc123DEF45&pp=xyz');
  assert.equal(msg.thumbnailURL, 'https://i.ytimg.com/vi/abc123DEF45/hqdefault.jpg', 'thumbnail carried for the loading cover');
  assert.equal(page.win.location.pathname, '/', 'browse URL untouched');
  assert.ok(page.messages.some((m) => m.type === 'scriptInstalled' && m.script === 'watch-router' && m.version === '0.4.0'));
}

// 1b. The thumbnail link of a card: the title is elsewhere in the card, the link only has a badge
{
  const text = (tag, attrs, value) => { const n = new Node(tag, attrs); n.textContent = value; return n; };
  const card = (label, extra = []) => {
    const badge = text('span', { class: 'yt-core-attributed-string' }, '12:34');
    const link = new Node('a', { href: '/watch?v=abc123DEF45', ...(label ? { 'aria-label': label } : {}) }, [badge, ...extra]);
    return { link, badge };
  };
  const tap = (node) => {
    const page = makePage({ role: 'browse' });
    page.click(node);
    return page.messages.find((m) => m.type === 'openWatch');
  };
  const a = card('');
  new Node('ytm-rich-item-renderer', {}, [a.link, text('h3', {}, 'The real title')]);
  let msg = tap(a.badge);
  assert.equal(msg.title, 'The real title', 'title from the card');
  assert.equal(msg.hasProgress, false);

  msg = tap(card('').badge);
  assert.equal(msg.title, null, 'a duration is no title');
  msg = tap(card('A useful title 12 minutes, 34 seconds').badge);
  assert.equal(msg.title, 'A useful title', 'spoken duration removed');
  const early = card('');
  new Node('ytm-rich-item-renderer', {}, [early.link, text('h3', {}, '9:41 on the iPhone')]);
  assert.equal(tap(early.badge).title, '9:41 on the iPhone', 'a title may begin with a time');

  const b = card('', [new Node('div', { class: 'ytThumbnailOverlayProgressBarHostWatchedProgressBar' })]);
  new Node('ytm-rich-item-renderer', {}, [b.link, text('h3', {}, 'Half watched')]);
  assert.equal(tap(b.badge).hasProgress, true, 'the red bar means a remembered position');
}

// 2. Browse role: absolute watch URL and other links
{
  const abs = new Node('a', { href: 'https://m.youtube.com/watch?v=zzz99988877' });
  const page = makePage({ role: 'browse' });
  const ev = page.click(abs);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(page.messages.find((m) => m.type === 'openWatch').videoId, 'zzz99988877');

  const other = new Node('a', { href: '/results?search_query=music' });
  const page2 = makePage({ role: 'browse' });
  const ev2 = page2.click(other);
  assert.equal(ev2.defaultPrevented, undefined, 'non-watch link passes through');
  assert.equal(page2.messages.some((m) => m.type === 'openWatch'), false);
}

// 3. Watch role: back control posts watchExit; /watch links pass; home link and the top-left
//    YouTube logo (a button inside ytm-home-logo) post tabSelect home.
{
  const icon = new Node('path');
  const back = new Node('button', { 'aria-label': 'Back' }, [icon]);
  const page = makePage({ role: 'watch', pathname: '/watch', search: '?v=abc123DEF45', target: icon });
  const ev = page.click(icon);
  assert.equal(ev.defaultPrevented, true, 'back swallowed');
  assert.equal(page.messages.filter((m) => m.type === 'watchExit').length, 1);

  const next = new Node('a', { href: '/watch?v=next1234567' });
  const evNext = page.click(next);
  assert.equal(evNext.defaultPrevented, undefined, 'related video link passes');
  assert.equal(page.messages.filter((m) => m.type === 'watchExit').length, 1);

  const home = new Node('a', { href: '/' });
  const evHome = page.click(home);
  assert.equal(evHome.defaultPrevented, true, 'home link swallowed');
  assert.equal(page.messages.filter((m) => m.type === 'watchExit').length, 1);
  assert.equal(page.messages.filter((m) => m.type === 'tabSelect' && m.tab === 'home').length, 1);
  assert.ok(page.logs().some((m) => /watch home link → tabSelect home/.test(m)));

  const logoIcon = new Node('path');
  const logoButton = new Node('button', { 'aria-label': 'YouTube Home', class: 'mobile-topbar-header-endpoint', key: 'logo' }, [logoIcon]);
  const logo = new Node('ytm-home-logo', {}, [logoButton]);
  const evLogo = page.click(logoIcon);
  assert.equal(evLogo.defaultPrevented, true, 'top-left logo swallowed');
  assert.equal(evLogo.immediate, true, 'propagation stopped');
  assert.equal(page.messages.filter((m) => m.type === 'tabSelect' && m.tab === 'home').length, 2);
  assert.ok(page.logs().some((m) => /watch home logo → tabSelect home/.test(m)));
}

// 4. Watch role: browse tap interception is inactive
{
  const link = new Node('a', { href: '/watch?v=abc123DEF45' });
  const page = makePage({ role: 'watch', pathname: '/watch', search: '?v=abc123DEF45' });
  const ev = page.click(link);
  assert.equal(ev.defaultPrevented, undefined, 'watch links are YouTube SPA navigation');
  assert.equal(page.messages.some((m) => m.type === 'openWatch'), false);
}

// 5. Off-host / sub-frame: marker only
{
  const page = makePage({ hostname: 'accounts.google.com', pathname: '/', role: 'browse' });
  assert.equal(page.win.__onlyuRouter, undefined, 'no router on other hosts');
  assert.ok(page.messages.some((m) => m.type === 'scriptInstalled'));
}

console.log('watch-router.js harness: all checks passed');
