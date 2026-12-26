// Onlyu — tab-bar.js
// Injection: document end, top YouTube frame only.
// Spec: docs/USERSCRIPTS.md §9.
//
// Supports the native pinned bottom tab bar (Home / Shorts / Subscriptions / You):
//  - Hides YouTube's own pivot bar in every view so there is only one bar on screen.
//  - Browse role: reports the selected tab (and the signed-in avatar URL) to native as
//    `tabState`, and exposes `window.__onlyuTabs.select(key)`, which clicks YouTube's real
//    pivot-bar item so navigation stays in YouTube's SPA router (no hard page reload).
//    Shorts has no pivot bar, so there it follows a link inside YouTube's app instead (v0.1.2).
//  - Watch role: the watch page has no pivot bar; native switches tabs from its own bar.
(function () {
  'use strict';

  var VERSION = '0.1.2';

  // Rests while this web view is covered (page-idle.js).
  function every(fn, ms) {
    var page = window.__onlyuPage;
    if (page && typeof page.every === 'function') { page.every(fn, ms); } else { setInterval(fn, ms); }
  }

  var SCRIPT = 'tab-bar';
  var STYLE_ID = 'onlyu-tabbar-style';

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuTabs) { return; }

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }

  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  if (!onYouTubeHost() || !isTopFrame) {
    post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
    return;
  }

  var role = String(window.__onlyuRole || 'browse');
  if (!window.__onlyuRole) {
    try { role = /^\/(watch|shorts)\b/.test(String(location.pathname || '')) ? 'watch' : 'browse'; } catch (e) { role = 'browse'; }
  }
  var isBrowse = role !== 'watch';

  // Stable class names from YouTube's mobile pivot bar (verified live on m.youtube.com):
  //   Home -> pivot-w2w, Shorts -> pivot-shorts, Subscriptions -> pivot-subs, You -> pivot-you
  var TAB_CLASS = {
    home: 'pivot-w2w',
    shorts: 'pivot-shorts',
    subscriptions: 'pivot-subs',
    you: 'pivot-you'
  };
  var TAB_PATH = { home: '/', shorts: '/shorts', subscriptions: '/feed/subscriptions', you: '/feed/you' };
  var LINK_FALLBACK_MS = 1500;
  var TAB_KEYS = ['home', 'shorts', 'subscriptions', 'you'];

  function normalizeTab(key) {
    var s = String(key || '').toLowerCase();
    if (s === 'home' || s === 'shorts' || s === 'subscriptions' || s === 'subs' || s === 'you') {
      return s === 'subs' ? 'subscriptions' : s;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Hide YouTube's own pivot bar (native owns the bar in both web views)
  // ---------------------------------------------------------------------------

  function ensureStyle() {
    try {
      if (document.getElementById(STYLE_ID)) { return; }
      var style = document.createElement('style');
      style.id = STYLE_ID;
      // Keep the pivot bar laid out (opacity 0, not display:none): YouTube lazy-loads the
      // signed-in avatar <img> inside it only when the bar has a layout box. It is invisible
      // and click-through underneath the native bar.
      style.textContent =
        'ytm-pivot-bar-renderer { opacity: 0 !important; pointer-events: none !important; }\n' +
        'html[has-pivot-bar="true"] ytm-app, [has-pivot-bar="true"] ytm-app { padding-bottom: 0 !important; }';
      (document.head || document.documentElement).appendChild(style);
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // Browse role: read selected tab + avatar, select a tab
  // ---------------------------------------------------------------------------

  function tabElements() {
    try {
      var list = document.querySelectorAll('ytm-pivot-bar-item-renderer [role="tab"]');
      if (list && list.length) { return list; }
    } catch (e) {}
    return [];
  }

  function classifyTab(el) {
    if (!el) { return null; }
    var cls = '';
    try { cls = String(el.className || '') + ' ' + String((el.parentElement && el.parentElement.className) || ''); } catch (e) {}
    for (var i = 0; i < TAB_KEYS.length; i++) {
      var key = TAB_KEYS[i];
      if (new RegExp('(^|\\s)' + TAB_CLASS[key] + '(\\s|$)').test(cls)) { return key; }
    }
    var text = '';
    try {
      var item = (el.closest && el.closest('ytm-pivot-bar-item-renderer')) || el;
      text = String(item.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
    } catch (e) { text = ''; }
    if (/^home\b/.test(text)) { return 'home'; }
    if (/^shorts\b/.test(text)) { return 'shorts'; }
    if (/^subscriptions?\b/.test(text)) { return 'subscriptions'; }
    if (/^(you|profile)\b/.test(text)) { return 'you'; }
    return null;
  }

  function inferTabFromPath() {
    try {
      var p = String(location.pathname || '/');
      if (/^\/shorts\b/.test(p)) { return 'shorts'; }
      if (/^\/feed\/subscriptions\b/.test(p)) { return 'subscriptions'; }
      if (/^\/(feed\/(you|library|channels|history|playlists)|playlist|account|channel)\b/.test(p)) { return 'you'; }
      if (p === '/' || p === '') { return 'home'; }
    } catch (e) {}
    return null;
  }

  function findTabElement(key) {
    var cls = TAB_CLASS[key];
    try {
      var direct = document.querySelector('.' + cls + '[role="tab"]');
      if (direct) { return direct; }
      var directItem = document.querySelector('ytm-pivot-bar-item-renderer.' + cls);
      if (directItem) {
        return directItem.querySelector('[role="tab"]') || directItem;
      }
    } catch (e) {}
    // Fallback: match by label text inside the pivot bar items.
    var tabs = tabElements();
    for (var i = 0; i < tabs.length; i++) {
      if (classifyTab(tabs[i]) === key) { return tabs[i]; }
    }
    return null;
  }

  function readState() {
    if (!isBrowse) { return null; }
    var active = null;
    var tabs = tabElements();
    for (var i = 0; i < tabs.length; i++) {
      var selected = '';
      try { selected = String(tabs[i].getAttribute('aria-selected') || ''); } catch (e) {}
      if (selected === 'true') { active = classifyTab(tabs[i]); if (active) { break; } }
    }
    if (!active) { active = inferTabFromPath(); }
    var avatarURL = null;
    try {
      var img = document.querySelector('ytm-pivot-bar-item-renderer .pivot-you img') ||
                document.querySelector('.pivot-you img') ||
                document.querySelector('ytm-pivot-bar-item-renderer avatar-view-model img');
      if (img) {
        var src = String(img.currentSrc || img.src || img.getAttribute('src') || '');
        if (/^https?:\/\//.test(src)) { avatarURL = src; }
      }
    } catch (e) { avatarURL = null; }
    return { active: active, avatarURL: avatarURL };
  }

  var lastStateKey = null;
  function postState(force) {
    if (!isBrowse) { return; }
    var state = readState();
    if (!state) { return; }
    var key = String(state.active || '') + '|' + String(state.avatarURL || '');
    if (!force && key === lastStateKey) { return; }
    lastStateKey = key;
    post({ type: 'tabState', active: state.active, avatarURL: state.avatarURL });
  }

  function fireClick(el) {
    try {
      if (typeof el.click === 'function') { el.click(); return; }
    } catch (e) {}
    try {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    } catch (e) {}
  }

  // For pages without a pivot bar (Shorts). YouTube's router follows a link inside its app
  // element without a page load; a link directly in the body would load the page again.
  function followLink(name) {
    var app = document.querySelector('ytm-app');
    if (!app) { return false; }
    var from = String(location.pathname || '');
    if (name === 'shorts' && /^\/shorts\b/.test(from)) { return true; }
    var link = document.createElement('a');
    link.setAttribute('href', TAB_PATH[name]);
    link.setAttribute('aria-hidden', 'true');
    link.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
    app.appendChild(link);
    fireClick(link);
    log('info', 'tab select ' + name + ' through a link (no pivot bar)');
    setTimeout(function () {
      try { link.remove(); } catch (e) {}
      if (String(location.pathname || '') !== from) { return; }
      log('warn', 'tab select ' + name + ': the link did nothing; loading the page');
      location.href = TAB_PATH[name];
    }, LINK_FALLBACK_MS);
    return true;
  }

  function selectTab(key) {
    var name = normalizeTab(key);
    if (!isBrowse || !name) { return false; }
    var before = readState();
    var el = findTabElement(name);
    if (!el) {
      try { if (followLink(name)) { return true; } } catch (e) {}
      log('warn', 'tab select ' + name + ': pivot item not found (pivot=' +
        (document.querySelector('ytm-pivot-bar-renderer') ? 'yes' : 'no') + ')');
      return false;
    }
    var item = null;
    try { item = el.closest ? el.closest('ytm-pivot-bar-item-renderer') : null; } catch (e) {}
    fireClick(el);
    log('info', 'tab select ' + name + ' (was ' + String((before && before.active) || '-') + ')');
    postState(true);
    // Safety fallback: if YouTube attached the handler to the outer item instead of the
    // role=tab element, and the selection did not move, click the outer item too.
    if (!before || before.active !== name) {
      setTimeout(function () {
        try {
          var after = readState();
          if (after && after.active === name) { return; }
          if (item) {
            fireClick(item);
            log('debug', 'tab select ' + name + ': retried on pivot item');
            postState(true);
          }
        } catch (e) {}
      }, 700);
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Reconcile loop + navigation listeners
  // ---------------------------------------------------------------------------

  var lastReconcileAt = 0;
  var barObserver = null;
  var observedBar = null;
  var appObserver = null;

  function observePivotBar() {
    try {
      var bar = document.querySelector('ytm-pivot-bar-renderer');
      if (bar === observedBar) { return; }
      if (barObserver) { barObserver.disconnect(); }
      barObserver = null;
      observedBar = bar;
      if (!bar) { return; }
      barObserver = new MutationObserver(function () { scheduleReconcile(false); });
      barObserver.observe(bar, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-selected'] });
    } catch (e) {}
  }

  function reconcile(force) {
    lastReconcileAt = Date.now();
    ensureStyle();
    if (!isBrowse) { return; }
    observePivotBar();
    postState(!!force);
  }

  function scheduleReconcile(force) {
    setTimeout(function () { try { reconcile(force); } catch (e) {} }, 120);
  }

  try {
    ensureStyle();
    reconcile(true);
    every(function () {
      try {
        // A bit faster after navigations, otherwise 1 s is cheap: only two selectors.
        if (Date.now() - lastReconcileAt >= 1000) { reconcile(false); }
      } catch (e) {}
    }, 500);
    window.addEventListener('yt-navigate-finish', function () { scheduleReconcile(true); });
    window.addEventListener('yt-page-data-updated', function () { scheduleReconcile(false); });
    document.addEventListener('yt-navigate-finish', function () { scheduleReconcile(true); }, true);
    document.addEventListener('yt-page-data-updated', function () { scheduleReconcile(false); }, true);
    window.addEventListener('popstate', function () { scheduleReconcile(true); });
    window.addEventListener('hashchange', function () { scheduleReconcile(true); });
    try {
      // Watch the few direct app children for a re-rendered pivot bar; the bar itself is
      // observed for aria-selected changes. Do not observe the whole page/feed.
      var app = document.querySelector('ytm-app');
      if (app) {
        appObserver = new MutationObserver(function () { scheduleReconcile(false); });
        appObserver.observe(app, { childList: true });
      }
    } catch (e) {}
  } catch (e) {
    log('warn', 'tab-bar setup failed: ' + e);
  }

  window.__onlyuTabs = {
    version: VERSION,
    role: role,
    select: selectTab,
    state: readState,
    refresh: function () { reconcile(true); }
  };

  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
})();
