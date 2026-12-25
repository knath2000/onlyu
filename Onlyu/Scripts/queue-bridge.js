// Onlyu — queue-bridge.js
// Injection: document end, all frames, page world.
// Spec: docs/USERSCRIPTS.md §5.
//
// v0.2.0 (Phase 5):
//   - Injects "Play next in queue" and "Play last in queue" at the top of YouTube's
//     three-dot video menu (the bottom sheet that opens from a video row's "More actions" /
//     "Action menu" button and from the watch page's action bar). The rows are cloned from
//     YouTube's own menu rows so they match the native menu styling and icon size; the sheet
//     wrapper's inline max-height is relaxed to `none` so the taller sheet is not clipped.
//   - Tracks the main watch-page player (never feed previews) and posts `player` messages
//     (videoChanged / playing / paused / ended / timeupdate) and `navigation` messages.
//   - Exposes window.__onlyuQueue: probe(id), getState(). Native opens videos itself
//     (watch-lifecycle.js); this script only reports.
//
// Only the top YouTube frame is active. Sub-frames and other hosts get only the version
// marker and scriptInstalled message, so they can never fight the main player or open sheets.
(function () {
  'use strict';

  var VERSION = '0.4.1';

  // Rests while this web view is covered (page-idle.js).
  function every(fn, ms) {
    var page = window.__onlyuPage;
    if (page && typeof page.every === 'function') { page.every(fn, ms); } else { setInterval(fn, ms); }
  }

  var SCRIPT = 'queue-bridge';

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuQueue) { return; }

  // ===========================================================================
  // Selectors / labels — the single place to edit when YouTube changes its markup.
  // (Verified against m.youtube.com 2026-12-19, mobile web, iPhone UA.)
  // ===========================================================================

  // Three-dot buttons next to a video row and in the watch page action bar.
  var MENU_BUTTON_LABEL_RE = /^(more actions|action menu)$/i;

  // Video metadata renderers (home lockups, watch "Up next" rows, search/subscription rows).
  var RENDERER_SELECTOR = [
    'yt-lockup-view-model',
    'yt-video-with-context-renderer',
    'ytm-video-with-context-renderer',
    'ytm-media-item',
    'ytm-compact-video-renderer',
    'ytm-video-renderer',
    'ytm-grid-video-renderer',
    'ytm-playlist-video-renderer',
    'ytm-playlist-panel-video-renderer',
    'ytm-rich-item-renderer',
    'ytd-rich-item-renderer',
    'ytd-video-renderer',
    'ytd-compact-video-renderer',
    'ytd-grid-video-renderer',
    'ytd-playlist-video-renderer'
  ].join(', ');

  // Watch page action bar (its three-dot menu belongs to the currently playing video).
  var WATCH_ACTION_BAR_SELECTOR = [
    'yt-compactify-video-action-bar-view-model',
    'yt-overflow-menu-button-view-model',
    'ytm-slim-video-metadata-section-renderer'
  ].join(', ');

  // Open bottom sheets / popup menus.
  var SHEET_WRAPPER_SELECTOR = [
    '.ytSpecBottomSheetLayoutContentWrapper',
    'ytm-menu-popup-renderer',
    'tp-yt-paper-dialog'
  ].join(', ');

  var NEW_LIST_SELECTOR = 'yt-list-view-model[role="menu"]';
  var OLD_LIST_SELECTOR = '.bottom-sheet-media-menu-item';
  var OLD_ROW_SELECTOR = 'ytm-menu-navigation-item-renderer, ytm-menu-service-item-renderer, ytm-menu-item, ytm-menu-popup-item-renderer';

  // A sheet is treated as a video's three-dot menu only when at least one of its own
  // (non-Onlyu) rows carries one of these labels. This prevents injecting into the share
  // sheet, playlist picker, description sheet, etc., even within the context TTL.
  var VIDEO_MENU_MARKERS = {
    'save to watch later': 1,
    'save to playlist': 1,
    'download video': 1,
    'not interested': 1,
    'remove from queue': 1,
    'dont recommend channel': 1,
    "don't recommend channel": 1,
    'report': 1,
    'save': 1,
    'share': 1
  };

  // Material icon paths (24×24) for the two queue rows.
  var ACTION_NEXT = {
    key: 'next',
    message: 'addNext',
    label: 'Play next in queue',
    path: 'M3 10h11v2H3v-2zm0-4h11v2H3V6zm0 8h7v2H3v-2zm13-1v8l6-4-6-4z'
  };
  var ACTION_LAST = {
    key: 'last',
    message: 'addLast',
    label: 'Play last in queue',
    path: 'M14 10H2v2h12v-2zm0-4H2v2h12V6zM2 16h8v-2H2v2zm16-4v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4z'
  };
  var QUEUE_ACTIONS = [ACTION_NEXT, ACTION_LAST];
  var ACTION_ATTR = 'data-onlyu-queue-action';

  // A press only applies to the sheet it opens, which appears well within this time.
  var MENU_CONTEXT_TTL_MS = 15000;
  var SWEEP_INTERVAL_MS = 1000;
  var NAV_SETTLE_MS = 500;
  var TIMEUPDATE_THROTTLE_MS = 5000;
  var VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }

  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  // Announce in every frame; only the top YouTube frame does anything else.
  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
  if (!onYouTubeHost() || !isTopFrame) {
    window.__onlyuQueue = { version: VERSION, passive: true };
    return;
  }

  // ===========================================================================
  // Small helpers
  // ===========================================================================

  function clean(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function textOf(node) {
    if (!node) { return ''; }
    return clean(node.textContent || node.innerText || '');
  }

  function num(value) {
    var n = Number(value);
    return isFinite(n) ? n : null;
  }

  function rectOf(el) {
    try { return el && el.getBoundingClientRect ? el.getBoundingClientRect() : null; } catch (e) { return null; }
  }

  function visible(el) {
    if (!el) { return false; }
    var r = rectOf(el);
    if (!r || r.width <= 0 || r.height <= 0) { return false; }
    try {
      var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) { return false; }
    } catch (e) { /* ignore */ }
    return true;
  }

  function hasClassToken(el, re) {
    try { return re.test(String(el.className || (el.getAttribute && el.getAttribute('class')) || '')); } catch (e) { return false; }
  }

  function matches(el, selector) {
    try {
      if (el.matches) { return el.matches(selector); }
      if (el.msMatchesSelector) { return el.msMatchesSelector(selector); }
    } catch (e) { /* ignore */ }
    return false;
  }

  function closest(el, selector) {
    try {
      if (el && el.closest) { return el.closest(selector); }
    } catch (e) { /* ignore */ }
    return null;
  }

  function thumbFor(videoId) {
    return videoId ? 'https://i.ytimg.com/vi/' + encodeURIComponent(videoId) + '/hqdefault.jpg' : null;
  }

  function parseVideoIdFromHref(href) {
    var s = String(href || '');
    var m = s.match(/[?&]v=([A-Za-z0-9_-]{6,20})/) || s.match(/\/shorts\/([A-Za-z0-9_-]{6,20})/) ||
      s.match(/youtu\.be\/([A-Za-z0-9_-]{6,20})/);
    return m ? m[1] : null;
  }

  function parseDuration(text) {
    var m = String(text || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) { return null; }
    if (m[3] != null) { return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]); }
    return Number(m[1]) * 60 + Number(m[2]);
  }

  function stripYouTubeSuffix(title) {
    return clean(title).replace(/\s*-\s*YouTube$/, '');
  }

  // ===========================================================================
  // Main player / current video
  // ===========================================================================

  function isPreview(node) {
    return !!closest(node, 'ytm-video-preview, ytm-shorts-lockup-view-model, ytm-shorts-player, #shorts-player, ytd-video-preview, #video-preview-container, #video-preview-portal, #player-container-id:not(.sticky-player), ytm-reel-item-renderer');
  }

  function getMainPlayer() {
    // YouTube hoists the watch player (and, on other pages, a hover-preview player) into a
    // body-level `#player-container-id.player-container`. The real watch/mini player's
    // container carries `sticky-player`; the feed hover-preview portal does not.
    var candidates = document.querySelectorAll('#player-container-id.sticky-player #movie_player, ytm-watch #movie_player, ytd-watch-flexy #movie_player, ytd-app #movie_player');
    for (var i = 0; i < candidates.length; i++) {
      if (!isPreview(candidates[i])) { return candidates[i]; }
    }
    return null;
  }

  function getMainVideo() {
    var player = getMainPlayer();
    if (player) {
      var inside = player.querySelector('video.html5-main-video') || player.querySelector('video');
      if (inside) { return inside; }
    }
    var videos = document.querySelectorAll('video.html5-main-video');
    for (var j = 0; j < videos.length; j++) {
      if (!isPreview(videos[j]) && closest(videos[j], 'ytm-watch')) { return videos[j]; }
    }
    return null;
  }

  function isMainVideoTarget(target) {
    if (!target || target.tagName !== 'VIDEO') { return false; }
    if (isPreview(target)) { return false; }
    var player = getMainPlayer();
    if (!player) { return false; }
    if (target === getMainVideo()) { return true; }
    return closest(target, '#movie_player') === player;
  }

  function isWatchPath() {
    try { return /^\/watch\/?$/.test(location.pathname || ''); } catch (e) { return false; }
  }

  function urlVideoId() {
    try {
      if (window.URLSearchParams && location.search) {
        var id = new URLSearchParams(location.search).get('v');
        if (id && VIDEO_ID_RE.test(id)) { return id; }
      }
    } catch (e) { /* ignore */ }
    var m = String(location.href || '').match(/[?&]v=([A-Za-z0-9_-]{6,20})/);
    return m ? m[1] : null;
  }

  function currentPlayerData() {
    var player = getMainPlayer();
    if (!player) { return null; }
    try { return player.getVideoData ? player.getVideoData() : null; } catch (e) { return null; }
  }

  function validId(value) {
    return VIDEO_ID_RE.test(String(value || '')) ? String(value) : null;
  }

  // The live player first: ytInitialPlayerResponse is only ever the first video of this page.
  function playerResponse() {
    var player = getMainPlayer();
    try {
      var live = player && player.getPlayerResponse ? player.getPlayerResponse() : null;
      if (live) { return live; }
    } catch (e) { /* ignore */ }
    try { return window.ytInitialPlayerResponse || null; } catch (e2) { return null; }
  }

  // Details of the main player, or null fields where the player still holds another video.
  function getCurrentVideo() {
    var player = getMainPlayer();
    var video = getMainVideo();
    var watch = isWatchPath();
    var pd = currentPlayerData();
    var response = playerResponse();
    var details = response && response.videoDetails;
    var playerId = validId(pd && pd.video_id);
    var videoId = (watch ? urlVideoId() : null) || playerId || validId(details && details.videoId);
    if (!videoId) { return null; }
    if (!player && !video && !watch) { return null; }
    if (playerId !== videoId) { pd = null; }
    if (!details || details.videoId !== videoId) { details = null; }
    if (!pd && !details) {
      return { videoId: videoId, title: null, channel: null, duration: null, thumbnailURL: thumbFor(videoId) };
    }

    var title = clean((pd && pd.title) || (details && details.title) || '');
    if (!title) { title = stripYouTubeSuffix(document.title); }
    var channel = clean((pd && pd.author) || (details && details.author) || '');
    if (!channel) {
      var owner = document.querySelector('ytm-watch ytm-channel-bar-view-model a, ytm-watch ytm-slim-video-metadata-section-renderer a[href^="/@"], ytm-watch ytm-slim-video-metadata-section-renderer a[href^="/channel/"]');
      channel = textOf(owner);
    }
    var duration = null;
    if (video && isFinite(video.duration) && video.duration > 0) { duration = video.duration; }
    if (duration == null && player && player.getDuration) { try { duration = num(player.getDuration()); } catch (e) { /* ignore */ } }
    if ((duration == null || duration <= 0) && details && details.lengthSeconds != null) { duration = num(details.lengthSeconds); }

    return {
      videoId: String(videoId),
      title: title || null,
      channel: channel || null,
      duration: duration != null && duration > 0 ? duration : null,
      thumbnailURL: thumbFor(videoId)
    };
  }

  // ===========================================================================
  // Video metadata from a feed / search / related row
  // ===========================================================================

  function firstText(root, selectors) {
    for (var i = 0; i < selectors.length; i++) {
      var nodes;
      try { nodes = root.querySelectorAll(selectors[i]); } catch (e) { continue; }
      for (var j = 0; j < nodes.length && j < 6; j++) {
        var t = textOf(nodes[j]);
        if (t) { return t; }
      }
    }
    return '';
  }

  function extractFromRenderer(renderer) {
    if (!renderer) { return null; }
    var videoId = null;
    var links;
    try { links = renderer.querySelectorAll('a[href*="watch?v="], a[href*="/shorts/"], a[href*="youtu.be/"]'); } catch (e) { links = []; }
    for (var i = 0; i < links.length && !videoId; i++) {
      videoId = parseVideoIdFromHref(links[i].getAttribute('href'));
    }
    if (!videoId) {
      // New lockups also carry "content-id-<videoId>" on the inner view-model div.
      var idNodes;
      try { idNodes = renderer.querySelectorAll('[class*="content-id-"]'); } catch (e2) { idNodes = []; }
      for (var k = 0; k < idNodes.length && !videoId; k++) {
        var m = String(idNodes[k].className || '').match(/content-id-([A-Za-z0-9_-]{6,20})/);
        if (m) { videoId = m[1]; }
      }
      if (!videoId && hasClassToken(renderer, /content-id-/)) {
        var own = String(renderer.className || '').match(/content-id-([A-Za-z0-9_-]{6,20})/);
        if (own) { videoId = own[1]; }
      }
    }
    if (!videoId) { return null; }

    // Title: specific title nodes first, then the watch link's own text, then its aria-label.
    var title = firstText(renderer, [
      'a.ytLockupMetadataViewModelTitle',
      '[class*="lockupMetadataViewModelTitle"]',
      '.media-item-headline',
      'h3 .ytAttributedStringHost',
      'h3',
      '#video-title',
      'a#video-title',
      '[class*="video-title"]',
      'yt-formatted-string#video-title',
      '[class*="videoTitle"]'
    ]);
    if (!title) {
      for (var t = 0; t < links.length && !title; t++) {
        if (parseVideoIdFromHref(links[t].getAttribute('href')) === videoId) {
          title = textOf(links[t]);
        }
      }
    }
    if (!title) {
      for (var a = 0; a < links.length && !title; a++) {
        if (parseVideoIdFromHref(links[a].getAttribute('href')) === videoId) {
          var aria = clean(links[a].getAttribute('aria-label') || '');
          if (aria) { title = clean(aria.split(/\s+by\s+/i)[0]); }
        }
      }
    }

    // Channel.
    var channel = firstText(renderer, [
      '.ytmBadgeAndBylineRendererItemByline .ytAttributedStringHost',
      '.ytmBadgeAndBylineRendererItemByline',
      'yt-content-metadata-view-model .ytContentMetadataViewModelMetadataText',
      '#channel-name a',
      '#channel-name yt-formatted-string',
      'ytd-channel-name a',
      '[class*="channelName"]',
      '.media-item-info a[href^="/@"], .media-item-info a[href^="/channel/"]'
    ]);
    // The first metadata text can be "Channel and 2 more" — keep it readable.
    channel = clean(channel.replace(/^Go to channel\s+/i, ''));

    // Duration: thumbnail overlay badge text (first clock-looking value inside the row).
    var duration = null;
    var durSelectors = [
      'ytm-thumbnail-overlay-time-status-renderer .ytBadgeShapeText',
      'ytm-thumbnail-overlay-time-status-renderer',
      '.ytThumbnailBottomOverlayViewModelBadgeContainer .ytBadgeShapeText',
      '[class*="time-status"]',
      '[class*="duration"]'
    ];
    for (var d = 0; d < durSelectors.length && duration == null; d++) {
      var durNodes;
      try { durNodes = renderer.querySelectorAll(durSelectors[d]); } catch (e3) { continue; }
      for (var n = 0; n < durNodes.length && n < 8; n++) {
        var parsed = parseDuration(textOf(durNodes[n]));
        if (parsed != null) { duration = parsed; break; }
      }
    }
    if (duration == null) {
      var leaves;
      try { leaves = renderer.querySelectorAll('span, div'); } catch (e4) { leaves = []; }
      var limit = Math.min(leaves.length, 400);
      for (var l = 0; l < limit; l++) {
        if (leaves[l].children && leaves[l].children.length > 0) { continue; }
        var pd = parseDuration(textOf(leaves[l]));
        if (pd != null) { duration = pd; break; }
      }
    }

    return {
      videoId: String(videoId),
      title: title || null,
      channel: channel || null,
      duration: duration,
      thumbnailURL: thumbFor(videoId)
    };
  }

  function isWatchActionBarButton(btn) {
    return !!closest(btn, WATCH_ACTION_BAR_SELECTOR);
  }

  // Resolve which video a three-dot button belongs to. Returns { video, at } or null.
  function resolveContextForButton(btn) {
    if (!btn) { return null; }
    if (isWatchActionBarButton(btn)) {
      var current = getCurrentVideo();
      return current ? { video: current, at: Date.now() } : null;
    }
    var node = btn.parentElement; // the button's own wrapper is never the renderer itself
    for (var depth = 0; node && depth < 16; depth++, node = node.parentElement) {
      var tag = String(node.tagName || '').toUpperCase();
      if (tag === 'BODY' || tag === 'HTML' || tag === 'YTM-APP') { break; }
      if (matches(node, RENDERER_SELECTOR) || hasClassToken(node, /(lockup-view-model|video-renderer|video-with-context)/i)) {
        var video = extractFromRenderer(node);
        if (video) { return { video: video, at: Date.now() }; }
        // The nearest renderer had no watch link (channel row, playlist header, …):
        // do not climb further and accidentally grab a different video.
        break;
      }
    }
    return null;
  }

  // ===========================================================================
  // Three-dot menu enhancement
  // ===========================================================================

  var lastMenuContext = null;

  function freshContext() {
    if (!lastMenuContext) { return null; }
    if (Date.now() - lastMenuContext.at > MENU_CONTEXT_TTL_MS) { lastMenuContext = null; return null; }
    return lastMenuContext;
  }

  function clickElement(el) {
    try {
      if (el && typeof el.click === 'function') { el.click(); return true; }
      if (el && el.dispatchEvent) {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  // Capture-phase: remember which video's three-dot button was tapped right before YouTube
  // opens the bottom sheet.
  document.addEventListener('click', function (ev) {
    try {
      var target = ev && ev.target;
      if (!target || !target.closest) { return; }
      if (target.closest('[' + ACTION_ATTR + ']')) { return; }
      var btn = target.closest('button');
      if (!btn) { return; }
      var label = clean(btn.getAttribute('aria-label') || btn.getAttribute('title') || '');
      if (!MENU_BUTTON_LABEL_RE.test(label)) { return; }
      // Always replaced: a menu without a video (channel, playlist) must not reuse the last one.
      lastMenuContext = resolveContextForButton(btn);
      if (!lastMenuContext) { clearOpenSheets(); }
    } catch (e) { /* never break the page */ }
  }, true);

  function collectMenuEntries() {
    var entries = [];
    var seen = [];
    function add(entry) {
      if (!entry || !entry.list || seen.indexOf(entry.list) !== -1) { return; }
      seen.push(entry.list);
      entries.push(entry);
    }
    var wrappers;
    try { wrappers = document.querySelectorAll(SHEET_WRAPPER_SELECTOR); } catch (e) { wrappers = []; }
    for (var i = 0; i < wrappers.length; i++) {
      var w = wrappers[i];
      if (!visible(w)) { continue; }
      var list = null;
      try { list = w.querySelector(NEW_LIST_SELECTOR); } catch (e1) { list = null; }
      if (list) { add({ type: 'list', wrapper: w, list: list }); continue; }
      var old = null;
      try { old = w.querySelector(OLD_LIST_SELECTOR); } catch (e2) { old = null; }
      if (old) { add({ type: 'old', wrapper: w, list: old }); continue; }
      var row = null;
      try { row = w.querySelector(OLD_ROW_SELECTOR); } catch (e3) { row = null; }
      if (row && row.parentElement) { add({ type: 'old', wrapper: w, list: row.parentElement }); }
    }
    // Sheets without the modern wrapper (older builds): `.bottom-sheet-media-menu-item`.
    var oldLists;
    try { oldLists = document.querySelectorAll(OLD_LIST_SELECTOR); } catch (e4) { oldLists = []; }
    for (var j = 0; j < oldLists.length; j++) {
      var ol = oldLists[j];
      if (!visible(ol)) { continue; }
      var host = closest(ol, SHEET_WRAPPER_SELECTOR) || ol.parentElement;
      add({ type: 'old', wrapper: host || ol, list: ol });
    }
    return entries;
  }

  function rowText(row) {
    if (!row) { return ''; }
    var t = '';
    try {
      var title = row.querySelector('.ytListItemViewModelTitle, span[role="text"], .ytAttributedStringHost');
      t = textOf(title);
    } catch (e) { /* ignore */ }
    if (!t) { t = textOf(row); }
    return clean(t.replace(/[\u2026.]+$/, '')).toLowerCase();
  }

  function ownRowTexts(entry) {
    var texts = [];
    var kids = entry.list.children || [];
    for (var i = 0; i < kids.length; i++) {
      var kid = kids[i];
      if (kid.getAttribute && kid.getAttribute(ACTION_ATTR)) { continue; }
      var t = rowText(kid);
      if (t) { texts.push(t); }
    }
    return texts;
  }

  function isVideoMenu(entry) {
    var texts = ownRowTexts(entry);
    if (!texts.length) { return false; }
    for (var i = 0; i < texts.length; i++) {
      if (VIDEO_MENU_MARKERS[texts[i]]) { return true; }
    }
    return false;
  }

  function setIcon(root, pathData) {
    if (!root) { return; }
    var svg = null;
    try { svg = root.querySelector('c3-icon svg') || root.querySelector('svg'); } catch (e) { svg = null; }
    if (!svg) { return; }
    try {
      while (svg.firstChild) { svg.removeChild(svg.firstChild); }
      var doc = svg.ownerDocument || document;
      var path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', pathData);
      svg.appendChild(path);
    } catch (e2) { /* keep the template icon if the SVG cannot be replaced */ }
  }

  function buildNewStyleItem(entry, action, video) {
    var list = entry.list;
    var template = null;
    var kids = list.children || [];
    for (var i = 0; i < kids.length; i++) {
      var kid = kids[i];
      if (kid.getAttribute && kid.getAttribute(ACTION_ATTR)) { continue; }
      if (String(kid.tagName || '').toUpperCase() === 'YT-LIST-ITEM-VIEW-MODEL') { template = kid; break; }
    }
    if (!template) {
      for (var j = 0; j < kids.length; j++) {
        var kid2 = kids[j];
        if (kid2.getAttribute && kid2.getAttribute(ACTION_ATTR)) { continue; }
        var inner = null;
        try { inner = kid2.querySelector('yt-list-item-view-model'); } catch (e) { inner = null; }
        if (inner) { template = inner; break; }
      }
    }
    if (!template) { return null; }

    var clone = template.cloneNode(true);
    clone.setAttribute(ACTION_ATTR, action.key);
    var clickable = null;
    try { clickable = clone.querySelector('[role="menuitem"]') || clone.querySelector('button, a'); } catch (e2) { clickable = null; }
    if (!clickable) { return null; }

    // Always use a <button> so tapping never navigates (signed-out templates are <a href>).
    var button = document.createElement('button');
    button.className = String(clickable.className || '').replace(/ytButtonOrAnchorAnchor/g, 'ytButtonOrAnchorButton');
    button.setAttribute('type', 'button');
    button.setAttribute('role', 'menuitem');
    while (clickable.firstChild) { button.appendChild(clickable.firstChild); }
    if (clickable.parentNode) { clickable.parentNode.replaceChild(button, clickable); }

    var titleEl = null;
    try { titleEl = clone.querySelector('.ytListItemViewModelTitle') || button.querySelector('[role="text"]') || button.querySelector('span'); } catch (e3) { titleEl = null; }
    if (titleEl) { titleEl.textContent = action.label; } else { button.textContent = action.label; }
    setIcon(clone, action.path);
    clone.addEventListener('click', function (ev) { onQueueAction(action, video, ev); }, true);
    return clone;
  }

  function buildOldStyleItem(entry, action, video) {
    var list = entry.list;
    var button = null;
    try { button = list.querySelector('button.menu-item-button, [role="menuitem"]'); } catch (e) { button = null; }
    if (!button) { return null; }

    // Clone the direct child of the list that contains the button (menu row wrapper).
    var row = button;
    while (row && row.parentElement && row.parentElement !== list) { row = row.parentElement; }
    if (!row) { return null; }
    var clone = row.cloneNode(true);
    clone.setAttribute(ACTION_ATTR, action.key);

    var btn = clone === row ? clone : (clone.querySelector('button.menu-item-button') || clone.querySelector('button'));
    if (!btn) { return null; }
    var labelEl = null;
    try { labelEl = btn.querySelector('span[role="text"]') || btn.querySelector('.ytAttributedStringHost') || btn.querySelector('span'); } catch (e2) { labelEl = null; }
    if (labelEl) { labelEl.textContent = action.label; } else { btn.textContent = action.label; }
    setIcon(clone, action.path);
    clone.addEventListener('click', function (ev) { onQueueAction(action, video, ev); }, true);
    return clone;
  }

  function removeOurItems(entry) {
    var kids = [];
    try { kids = Array.prototype.slice.call(entry.list.children || []); } catch (e) { kids = []; }
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].getAttribute && kids[i].getAttribute(ACTION_ATTR)) {
        try { entry.list.removeChild(kids[i]); } catch (e2) { /* ignore */ }
      }
    }
  }

  function ensureSheetExpanded(entry) {
    try {
      var wrapper = entry.wrapper;
      if (wrapper && wrapper.style && wrapper.style.maxHeight !== 'none') {
        wrapper.style.maxHeight = 'none';
      }
    } catch (e) { /* ignore */ }
  }

  function enhanceEntry(entry) {
    try {
      var wrapper = entry.wrapper;
      var ctx = freshContext();
      // Rows already there keep the video they were built for, however long the menu is open.
      if (!ctx && ownVideoRows(entry) && isVideoMenu(entry)) { return; }
      if (!isVideoMenu(entry) || !ctx) {
        removeOurItems(entry);
        if (wrapper && wrapper.removeAttribute) { wrapper.removeAttribute('data-onlyu-queue-for'); }
        return;
      }
      var video = ctx.video;
      var kids = entry.list.children || [];
      var first = kids[0];
      var second = kids[1];
      var already = kids.length >= 2 &&
        first && first.getAttribute && first.getAttribute(ACTION_ATTR) === ACTION_NEXT.key &&
        second && second.getAttribute && second.getAttribute(ACTION_ATTR) === ACTION_LAST.key;
      var sameVideo = wrapper && wrapper.getAttribute('data-onlyu-queue-for') === video.videoId;
      if (already && sameVideo) {
        // Still verify there are no stale duplicates left further down.
        for (var c = 2; c < kids.length; c++) {
          if (kids[c].getAttribute && kids[c].getAttribute(ACTION_ATTR)) { already = false; break; }
        }
      }
      if (!already || !sameVideo) {
        removeOurItems(entry);
        var before = entry.list.firstElementChild || null;
        var built = [];
        for (var i = 0; i < QUEUE_ACTIONS.length; i++) {
          var action = QUEUE_ACTIONS[i];
          var item = entry.type === 'list' ? buildNewStyleItem(entry, action, video) : buildOldStyleItem(entry, action, video);
          if (!item) { continue; }
          entry.list.insertBefore(item, before);
          built.push(item);
        }
        // Inserting before the same reference keeps QUEUE_ACTIONS order: next, last, originals.
        if (!built.length) { return; }
        if (wrapper && wrapper.setAttribute) { wrapper.setAttribute('data-onlyu-queue-for', video.videoId); }
        log('info', 'queue actions injected (' + entry.type + ') for ' + video.videoId + ' "' + String(video.title || '').slice(0, 60) + '"');
      }
      ensureSheetExpanded(entry);
      ensureSheetExpanded({ wrapper: entry.list });
    } catch (e) {
      log('warn', 'enhance sheet failed: ' + (e && e.message ? e.message : e));
    }
  }

  function enhanceOpenSheets() {
    // The first row of a video sheet only exists after a three-dot tap recorded a context.
    // Without one, skip the DOM queries entirely so playback mutations cost nothing.
    if (!lastMenuContext) { return; }
    freshContext();
    var entries = collectMenuEntries();
    for (var i = 0; i < entries.length; i++) { enhanceEntry(entries[i]); }
  }

  function ownVideoRows(entry) {
    return !!(entry.wrapper && entry.wrapper.getAttribute && entry.wrapper.getAttribute('data-onlyu-queue-for'));
  }

  function clearOpenSheets() {
    var entries = collectMenuEntries();
    for (var i = 0; i < entries.length; i++) {
      removeOurItems(entries[i]);
      try { entries[i].wrapper.removeAttribute('data-onlyu-queue-for'); } catch (e) { /* ignore */ }
    }
  }

  function closeSheet() {
    var selectors = ['ytw-scrim', '.ytSpecBottomSheetLayoutScrim', 'tp-yt-iron-overlay-backdrop', '[class*="BottomSheetLayoutScrim"]'];
    for (var s = 0; s < selectors.length; s++) {
      var nodes;
      try { nodes = document.querySelectorAll(selectors[s]); } catch (e) { nodes = []; }
      for (var i = nodes.length - 1; i >= 0; i--) {
        if (visible(nodes[i]) && clickElement(nodes[i])) { return true; }
      }
    }
    return false;
  }

  var lastAction = { video: null, at: 0 };
  function onQueueAction(action, video, ev) {
    if (ev) {
      try {
        if (ev.preventDefault) { ev.preventDefault(); }
        if (ev.stopPropagation) { ev.stopPropagation(); }
        if (ev.stopImmediatePropagation) { ev.stopImmediatePropagation(); }
      } catch (e) { /* ignore */ }
    }
    // Double tap while the sheet closes. `video` is a new object for every menu press.
    if (lastAction.video === video && Date.now() - lastAction.at < 600) { return; }
    lastAction = { video: video, at: Date.now() };
    post({ type: 'queue', action: action.message, video: video });
    log('info', 'queued (' + action.message + '): ' + video.videoId + ' "' + String(video.title || '').slice(0, 60) + '"');
    lastMenuContext = null;
    closeSheet();
  }

  // ===========================================================================
  // Player events
  // ===========================================================================

  var lastReportedVideoId = null;
  var lastTimeupdateAt = 0;

  function currentTimeOf(video) {
    return video && isFinite(video.currentTime) ? video.currentTime : null;
  }

  function rateOf(video) {
    return video && isFinite(video.playbackRate) ? video.playbackRate : null;
  }

  // The video the player last played. The address can already name the next one.
  var lastPlayingId = null;

  function reportPlayerEvent(name, video) {
    var pd = currentPlayerData();
    var videoId = validId(pd && pd.video_id) || (name === 'ended' ? lastPlayingId : null) || urlVideoId();
    if (name === 'playing') { lastPlayingId = videoId; }
    var cur = getCurrentVideo();
    var known = cur && cur.videoId === videoId ? cur : null;
    post({
      type: 'player',
      event: name,
      videoId: videoId,
      title: (known && known.title) || (pd && pd.title) || null,
      channel: (known && known.channel) || (pd && pd.author) || null,
      currentTime: currentTimeOf(video),
      duration: video && isFinite(video.duration) ? video.duration : null,
      rate: rateOf(video)
    });
  }

  function reportCurrentVideo(force) {
    var cur = getCurrentVideo();
    if (!cur) { return; }
    if (!force && cur.videoId === lastReportedVideoId) { return; }
    lastReportedVideoId = cur.videoId;
    var video = getMainVideo();
    post({
      type: 'player',
      event: 'videoChanged',
      videoId: cur.videoId,
      title: cur.title || '',
      channel: cur.channel || null,
      currentTime: currentTimeOf(video),
      duration: cur.duration,
      rate: rateOf(video)
    });
  }

  function handleMediaEvent(ev) {
    try {
      var target = ev && ev.target;
      if (!isMainVideoTarget(target)) { return; }
      var type = ev.type;
      var cur = getCurrentVideo();
      if (type === 'playing') {
        reportPlayerEvent('playing', target);
        if (cur && cur.videoId !== lastReportedVideoId) { reportCurrentVideo(false); }
      } else if (type === 'pause') {
        reportPlayerEvent('paused', target);
      } else if (type === 'ended') {
        reportPlayerEvent('ended', target);
      } else if (type === 'ratechange') {
        reportPlayerEvent('ratechange', target);
      } else if (type === 'timeupdate') {
        var now = Date.now();
        if (now - lastTimeupdateAt < TIMEUPDATE_THROTTLE_MS) { return; }
        lastTimeupdateAt = now;
        reportPlayerEvent('timeupdate', target);
      }
    } catch (e) { /* never break playback */ }
  }

  var MEDIA_EVENTS = ['playing', 'pause', 'ended', 'ratechange', 'timeupdate'];
  for (var me = 0; me < MEDIA_EVENTS.length; me++) {
    document.addEventListener(MEDIA_EVENTS[me], handleMediaEvent, true);
  }

  // ===========================================================================
  // Navigation tracking (SPA navigation keeps the document alive)
  // ===========================================================================

  var lastHref = null;

  function navigationKey() {
    // Ignore the hash: YouTube appends #bottom-sheet while a menu is open, which is not a
    // page navigation.
    try { return String(location.origin || '') + String(location.pathname || '') + String(location.search || ''); } catch (e) { return String(location.href || ''); }
  }

  function checkNavigation() {
    var href = navigationKey();
    if (href === lastHref) { return false; }
    var first = lastHref == null;
    lastHref = href;
    lastReportedVideoId = null;
    post({ type: 'navigation', url: href });
    if (!first) {
      schedule(function () { reportCurrentVideo(true); }, NAV_SETTLE_MS, 'nav-settle');
      schedule(function () { reportCurrentVideo(true); }, 1800, 'nav-late');
    } else {
      schedule(function () { reportCurrentVideo(false); }, NAV_SETTLE_MS, 'nav-settle');
    }
    return true;
  }

  var timers = {};
  function schedule(fn, delay, key) {
    if (key) {
      if (timers[key]) { clearTimeout(timers[key]); }
      timers[key] = setTimeout(function () { timers[key] = null; try { fn(); } catch (e) { /* ignore */ } }, delay);
    } else {
      setTimeout(function () { try { fn(); } catch (e) { /* ignore */ } }, delay);
    }
  }

  // ===========================================================================
  // window.__onlyuQueue — native → page commands
  // ===========================================================================

  // How a requested video is doing: 'playing', 'ready' (loaded, paused), 'failed' or 'loading'.
  function probe(id) {
    var pd = currentPlayerData();
    if (!pd || pd.video_id !== id) { return 'loading'; }
    var response = playerResponse();
    var details = response && response.videoDetails;
    var status = response && response.playabilityStatus && response.playabilityStatus.status;
    // A deleted video's response has no details to match.
    if (status && status !== 'OK' && (!details || details.videoId === id)) { return 'failed'; }
    var video = getMainVideo();
    if (!video || video.ended || !(video.readyState >= 2)) { return 'loading'; }
    return video.paused ? 'ready' : 'playing';
  }

  // The video YouTube itself would play after this one, or null.
  function upNext() {
    var player = getMainPlayer();
    var playing = currentPlayerData();
    try {
      var next = player.getWatchNextResponse();
      // Still the previous video's answer right after a navigation.
      var shown = next.currentVideoEndpoint && next.currentVideoEndpoint.watchEndpoint;
      if (shown && playing && shown.videoId !== playing.video_id) { return null; }
      var sets = next.contents.singleColumnWatchNextResults.autoplay.autoplay.sets;
      for (var i = 0; i < sets.length; i++) {
        var video = sets[i].autoplayVideo || sets[i].nextButtonVideo;
        var id = validId(video && video.watchEndpoint && video.watchEndpoint.videoId);
        if (id) { return id; }
      }
    } catch (e) { log('info', 'up next unavailable: ' + e); }
    return null;
  }

  function queueGetState() {
    var video = getMainVideo();
    var cur = getCurrentVideo();
    return {
      videoId: cur ? cur.videoId : null,
      title: cur ? cur.title : null,
      channel: cur ? cur.channel : null,
      currentTime: currentTimeOf(video),
      duration: cur ? cur.duration : null,
      rate: rateOf(video),
      paused: video ? !!video.paused : null,
      href: String(location.href)
    };
  }

  window.__onlyuQueue = {
    version: VERSION,
    probe: probe,
    upNext: upNext,
    getState: queueGetState,
    sweep: function () { try { checkNavigation(); enhanceOpenSheets(); } catch (e) { /* ignore */ } return true; }
  };

  // ===========================================================================
  // Boot: navigation check + sheet enhancement on mutations and a light interval
  // ===========================================================================

  function sweep() {
    try { checkNavigation(); } catch (e) { /* ignore */ }
    try { enhanceOpenSheets(); } catch (e2) { /* ignore */ }
  }

  try { sweep(); } catch (e) { /* ignore */ }

  try {
    var Observer = window.MutationObserver || window.WebKitMutationObserver;
    if (Observer && document.documentElement) {
      var pending = false;
      var observer = new Observer(function () {
        if (pending) { return; }
        pending = true;
        setTimeout(function () { pending = false; sweep(); }, 200);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  } catch (e3) { /* ignore */ }

  every(sweep, SWEEP_INTERVAL_MS);
})();
