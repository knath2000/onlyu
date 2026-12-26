// Onlyu — miniplayer.js
// Injection: document end, all frames, page world.
// Spec: docs/USERSCRIPTS.md §6.
//
// In-page miniplayer: the watch player shrinks into a floating card at the bottom-right of
// the page while YouTube's own UI keeps working. The player is never duplicated — this module
// only asks WebKit's own player to minimize (`movie_player.setMinimized(true)`, which shows
// `ytp-player-miniplayer-ui`) and pins YouTube's body-level player container
// (`#player-container-id`) with a fixed position. The host page (YouTube's mobile web client)
// owns the card; the native shell only supplies the swipe gesture.
//
// v0.1.0 (app v0.9.0):
//   - window.__onlyuMini API: prepare(x, y), canStartAt(x, y), commit(), enter(x, y),
//     exit(focus), cancel(), isActive(). The native shell resolves its swipe only after the
//     scroll freeze and the synchronous commit, so the video never scrolls away underneath.
//   - CSS: `<html class="onlyu-miniplayer">` pins `#player-container-id` bottom-right with
//     `!important` (YouTube writes inline position/top/height as the page scrolls).
//   - Watches YouTube's own miniplayer controls: close stops playback, expand returns to the
//     watch page or restores the normal watch layout.
//   - Keeps the watch page alive across SPA navigation where YouTube allows it, re-applies
//     `setMinimized`/`setActiveMiniplayer` if YouTube re-renders the player container, and
//     restores the watch layout on SPA navigation to a watch page.
// v0.2.0 (app v0.9.1):
//   - The swipe must start on the video itself (not the comments/description below it): the
//     native pan no longer starts the card from anywhere on the watch page.
//   - Top-left chevron-down control inside the player: tapping it enters the miniplayer, same
//     as the swipe. It is placed in the player's top control row and shifted clear of
//     YouTube's autoplay toggle; an overlay fallback puts it top-left when no row exists.
//   - On the mobile web player `setMinimized` is absent, so YouTube renders no
//     `ytp-miniplayer-ui`; the card therefore carries its own app-style controls: large round
//     pause/play and close buttons over the video (as in the YouTube app) and tap-to-expand.
//     Playback state is tracked so the button glyph flips.
// v0.7.1 (app v0.10.0):
//   - Fix card play/pause glyph: playing video showed the Play icon on activation. The glyph
//     (and toggle) now use the tracked card player/video first (state.cardPlayer/cardVideo)
//     instead of relying only on getMainPlayer()'s class-sensitive selectors; the initial
//     glyph is derived from actual playback state instead of being hardcoded; glyph state is
//     reset when controls are removed; document-level capture listeners (play/playing/pause/
//     ended) keep it synced even if YouTube replaces the <video>.
// v0.7.0 (app v0.10.0):
//   - Card is video + two big YouTube-app-style buttons only. All watch-page chrome
//     (#player-control-overlay, .player-controls-content, the top-controls portal with
//     autoplay/CC/gear/chevron/PiP, YouTube miniplayer UI and every sibling overlay) is
//     hidden while the card is active; fullscreen.js auto-hide cannot re-show it.
//   - Fix: the card-mode hide rule also matched .onlyu-miniplayer-controls, so our pause and
//     close buttons were never visible. Now only the chevron is hidden.
//   - Controls always render in card mode (even if YouTube mounts .ytp-miniplayer-ui) in a
//     fixed body-level layer above the player, with ~33vh translucent dark circles (pause/play
//     top-left, close top-right) and larger white glyphs matching the YouTube app miniplayer.
// v0.7.2:
//   - The chevron also enters the miniplayer for a paused video. Entry never calls play() or
//     pause(), so the video stays paused and the card shows its Play button; tapping it
//     resumes playback in the card via the existing player.playVideo()/video.play() path.
//     Ended, cued and unstarted players are still refused.
// v0.7.3:
//   - Unpin the watch-page player in the full-screen watch view. YouTube's mobile CSS makes
//     #player-container-id.sticky-player position:fixed so the video stays at the top while
//     the page scrolls; it now stays in the document flow (absolute, matching YouTube's
//     non-sticky .player-container) and scrolls away with the title/comments. The Onlyu
//     card (html.onlyu-miniplayer) and Shorts (body.page-shorts) keep their own pinning.
// v0.7.4:
//   - Unpin the "All / From channel / Related / For you" chip bar in the full-screen watch
//     view so it stays in flow and scrolls away with the player and comments; card and
//     Shorts are unaffected.
// v0.7.5:
//   - v0.7.4 targeted the wrong node (`ytm-chip-cloud-renderer.chip-bar`), which never gets
//     the pinned classes. The pinned element is the outer `ytm-related-chip-cloud-renderer`
//     (YouTube adds `chips-fixed-positioning`/`chips-visible` to it, sticky base height:0,
//     and `slot-open` to `.related-chips-slot-wrapper` with translateY(-48px)). The rule now
//     targets that element, forces it static/in-flow/always-visible at height:auto, and
//     neutralises the slot wrapper transforms, so the row scrolls naturally.
// v0.6.1 (app v0.9.9, build 32 script update):
//   - Tap-to-expand moves from the `.onlyu-miniplayer-tap` overlay div (which sat under
//     YouTube's `#player-control-overlay` touch surface in the card's stacking context, so
//     taps on the card body never reached it) to a window-capture tap detector. It fires only
//     while the card is active, ignores taps whose target is any control (top-controls portal
//     autoplay/CC/gear, Onlyu pause/close/PiP/chevron, YouTube miniplayer UI, menus/dialogs,
//     generic interactive elements), and calls expand() for taps on the card body.
// v0.6.0 (app v0.9.9, Stage 2 dual-webview shell):
//   - The watch page lives in its own WKWebView; miniplayer = that web view resized by Swift
//     to the card frame (no navigation at all). All Stage 1 route-return code (history.back,
//     in-app Home link, scroll restore, expansion navigation) is no longer called.
//   - CSS card mode fills the card-sized viewport edge to edge (the container is pinned to
//     100vw x 100vh; Swift applies the corner radius / position).
//   - enter() posts { type: "miniplayer", state: "active" } → native collapses the watch view.
//   - expand() posts closed with action "expand" (native grows the watch view back to full
//     screen; the watch page is still there underneath). closeMiniplayer() posts action "close".
//   - checkNavigation never closes an active card on watch-page route changes (auto-advance /
//     next inside the watch web view keeps the card alive and follows the video id).
// v0.5.3 (app v0.9.8):
//   - Build 30 logs: history.back returned home in-app and the card stayed active, then
//     `card video changed uRXy… → DiV…` (home feed preview taking over the main player?) and
//     the card was not visible on home. The card CSS never forced display/visibility/opacity;
//     YouTube hides the sticky player container on browse pages.
//   - Card CSS + applyCard now force display:block / visibility:visible / opacity:1 on the
//     container, the player and the real video (sheet !important + inline !important fallback).
//   - enter() snapshots the container / player / video nodes; applyCard keeps using those
//     tracked nodes while they are still in the document and logs when YouTube replaces them,
//     so a feed preview player cannot hijack the card. Video-id changes log currentSrc.
//   - While the card is active on a browse page, a throttled `card home:` diagnostics line
//     reports computed display/visibility/opacity, rect, tracked-vs-current player, sticky
//     class, minimized state, video id/paused and elementFromPoint at the card centre.
// v0.5.2 (app v0.9.7):
//   - Build 29 logs: `no in-app home link found` (mobile Home control is a pivot-bar custom
//     element, not a visible a[href="/"]) and then `nav / → /watch … active=1` → `card closed`.
//     checkNavigation only ran while the card was active, so the home→watch route change was
//     first noticed after entering and mistaken for "opened another video".
//   - The 700 ms sweep now runs checkNavigation() on every tick (inactive too), and the
//     yt-navigate-finish/start listeners are registered on window as well as document, so
//     lastWatchHref / watchDepth / browseMemo are fresh before the user minimizes.
//   - A delayed "browse → watch" observation for the same watch page the card was entered on
//     (state.returnTo pending, href === state.watchHref) re-applies the card instead of exit().
//   - returnToBrowse prefers history.back() whenever fromHistory is true (including home `/`),
//     falling back to the in-app link after 500 ms; deep links use the in-app link directly.
//   - clickInAppLink also scans pivot-bar items / [title="Home"] / [aria-label="Home"] / header
//     logo controls (not only anchors), dispatches MouseEvent when .click is absent, and logs
//     why nothing matched (counts, pivot-present/visible, sample hrefs) in diagnostics.
// v0.5.1 (app v0.9.6):
//   - Returning to home no longer uses a synthetic body-level anchor to `/` (YouTube did not
//     treat it as an SPA link, so WebKit hard-loaded the home page and destroyed the card).
//     Home now clicks YouTube's own visible in-app Home link (pivot bar / header logo), which
//     the router handles exactly like a user tap; non-home browse pages use history.back()
//     when the watch page was one step from them, with the in-app Home link as fallback.
//   - A sessionStorage marker detects and logs a document reload during an active card
//     (`page reloaded while miniplayer was active`) so device diagnostics show it immediately.
//   - Every checkNavigation URL transition is logged at debug level.
// v0.5.0 (app v0.9.5):
//   - Card widened to min(58vw, 300px) (landscape: min(34vw, 280px)).
//   - Minimizing returns to the browse page the video was opened from (remembered href +
//     scrollY), via history.back() when the watch page was pushed from it (single watch step)
//     and an SPA anchor navigation otherwise; falls back to `/` (home) when there is no browse
//     history. Playback continues in the body-level player container; scroll is re-applied
//     after YouTube renders the browse page.
//   - Expanding from the card on a browse page keeps the card until YouTube's SPA navigation
//     to the watch page completes, then restores the watch layout in place (no early unpin
//     flicker); a 1.8 s fallback closes the card if navigation never lands.
//   - state.videoId follows video changes inside the card (auto-advance / next) so tapping the
//     card opens the video actually playing.
// v0.4.1 (app v0.9.4):
//   - The chevron joins Onlyu's top-controls PORTAL (`[data-onlyu-top-controls]`, installed
//     by fullscreen.js v0.2.6 as the last child of `.player-controls-content` inside
//     `#player-control-overlay`). The real autoplay / CC / settings buttons are moved into
//     the same portal, over the top of the video and above YouTube's touch surface
//     (`div.player-controls-background`), so a press on any of them is a control tap and
//     never reaches the video. The portal lookup accepts it under the player container too
//     (the overlay is not always a descendant of #movie_player).
// v0.4.0 (app v0.9.3):
//   - The chevron joins Onlyu's shared top-controls layer (`[data-onlyu-top-controls]`,
//     installed by fullscreen.js v0.2.5 at document start). That layer pins the real
//     autoplay, CC, settings and PiP controls over the top of the video, above the player
//     overlays, so a press on any of them is a control tap and never reaches the video.
//   - Chevron activation: click (normal), plus touchend when WebKit withholds the
//     synthetic click after a swallowed press. A drag past 16 px is not a tap.
// v0.7.7:
//   - The native shell lets the card be dragged between corners. The card moves with the
//     finger, so the page sees little movement and could read a flick as a tap: native calls
//     setDragging(true/false), and taps and clicks are ignored during a drag and for 400 ms
//     after it (a 10 s timeout covers a missed "ended").
(function () {
  'use strict';

  var VERSION = '0.7.10';

  // Rests while this web view is covered (page-idle.js).
  function every(fn, ms) {
    var page = window.__onlyuPage;
    if (page && typeof page.every === 'function') { page.every(fn, ms); } else { setInterval(fn, ms); }
  }

  var SCRIPT = 'miniplayer';

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuMini) { return; }

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }

  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  // Announce in every frame; only the top YouTube frame drives the miniplayer.
  if (!onYouTubeHost() || !isTopFrame) {
    post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
    return;
  }

  var HTML_CLASS = 'onlyu-miniplayer';
  var STYLE_ID = 'onlyu-miniplayer-style';
  var PLAYER_CONTAINER_ID = 'player-container-id';
  var WATCH_RE = /^\/(watch|shorts)\b/;
  // YouTube's own miniplayer controls (rendered by the player's "miniplayer" module).
  var CLOSE_SELECTOR = '.ytp-miniplayer-close-button, .ytp-gated-actions-overlay-miniplayer-close-button';
  var EXPAND_SELECTOR = '.ytp-miniplayer-expand-watch-page-button';
  var MINI_UI_SELECTOR = '.ytp-miniplayer-ui';
  // Onlyu's own in-player controls.
  var CHEVRON_ATTR = 'data-onlyu-miniplayer-chevron';
  var CARD_CONTROLS_CLASS = 'onlyu-miniplayer-controls';
  var CARD_TOUCH_CLASS = 'onlyu-miniplayer-tap'; // legacy; the overlay div is no longer created

  var state = {
    active: false,
    videoId: null,
    watchHref: null,
    returnTo: null,     // { href, scrollY, fromHistory } browse page to return to on minimize
    expanding: false,   // SPA navigation to the watch page is in flight for expand()
    cardContainer: null, // the #player-container-id node the card owns (snapshotted at enter)
    cardPlayer: null,    // the #movie_player node the card owns
    cardVideo: null,     // the <video> playing in the card
    enterTimer: null,
    kickTimer: null,
  };
  var lastHomeStateLog = 0;

  // Last browse (non-watch) page the user was on and its scroll position. Updated while a
  // browse page is on screen; survives the watch page being shown, so minimizing can go back.
  var browseMemo = null;   // { href, scrollY }
  // Consecutive watch pages visited since the last browse page: 1 means the watch entry was
  // pushed directly from the remembered browse page, so history.back() returns to it.
  var watchDepth = 0;
  var restoreScroll = null; // { y, href, tries }

  // ===========================================================================
  // DOM helpers
  // ===========================================================================

  function schedule(fn, delay) {
    if (!delay) { setTimeout(function () { try { fn(); } catch (e) { /* ignore */ } }, 0); return; }
    return setTimeout(function () { try { fn(); } catch (e) { /* ignore */ } }, delay);
  }

  function isVisible(el) {
    if (!el) { return false; }
    try {
      if (!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)) { return false; }
      var style = window.getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none';
    } catch (e) { return false; }
  }

  function isPreview(node) {
    var el = node;
    while (el && el.nodeType === 1) {
      var tag = String(el.tagName || '').toUpperCase();
      var id = el.id || '';
      var cls = String(el.className || '');
      if (tag === 'YTM-VIDEO-PREVIEW' || tag === 'YTD-VIDEO-PREVIEW' ||
          tag === 'YTM-SHORTS-PLAYER' || id === 'shorts-player' || id === 'video-preview-container' ||
          id === 'video-preview-portal' ||
          (id === PLAYER_CONTAINER_ID && cls.indexOf('sticky-player') < 0)) {
        return true;
      }
      el = el.parentElement;
    }
    return false;
  }

  function getMainPlayer() {
    var candidates = document.querySelectorAll(
      '#player-container-id.sticky-player #movie_player, ytm-watch #movie_player, ytd-watch-flexy #movie_player, ytd-app #movie_player'
    );
    for (var i = 0; i < candidates.length; i++) {
      if (!isPreview(candidates[i])) { return candidates[i]; }
    }
    // When native shrank the page before card mode (its player failed on the card), YouTube has
    // dropped `sticky-player` for the small viewport.
    if (location.pathname === '/watch') {
      return document.querySelector('#player-container-id #movie_player');
    }
    return null;
  }

  function getMainVideo(player) {
    if (!player) { return null; }
    var video = player.querySelector('video.html5-main-video') || player.querySelector('video');
    if (video) { return video; }
    var all = document.querySelectorAll('#movie_player video');
    for (var i = 0; i < all.length; i++) {
      if (!isPreview(all[i])) { return all[i]; }
    }
    return null;
  }

  function playerContainer() {
    return document.getElementById(PLAYER_CONTAINER_ID);
  }

  function playerRect(player) {
    if (!player) { return null; }
    try {
      var rect = player.getBoundingClientRect();
      if (!rect || !rect.width || !rect.height) { return null; }
      return rect;
    } catch (e) { return null; }
  }

  // The chevron may enter while playing, paused or buffering. Ended, cued and unstarted
  // players stay out: there is no paused frame to show and nothing for the card Play button
  // to resume. Paused is allowed and is never auto-resumed by entering the card.
  function canEnterMiniplayer(player, video) {
    if (!player) { return false; }
    if (video && video.ended) { return false; }
    try {
      if (typeof player.getPlayerState === 'function') {
        var playerState = player.getPlayerState();
        if (playerState === 0 || playerState === 5 || playerState === -1) { return false; }
        if (playerState === 1 || playerState === 2 || playerState === 3) { return true; }
      }
    } catch (e) { /* fall through to the video */ }
    return !!(video && !video.ended);
  }

  function currentVideoId() {
    try {
      var player = getMainPlayer();
      if (player && typeof player.getVideoData === 'function') {
        var data = player.getVideoData();
        if (data && data.video_id) { return String(data.video_id); }
      }
    } catch (e) { /* fall through */ }
    var match = String(location.href || '').match(/[?&]v=([A-Za-z0-9_-]{6,20})/);
    return match ? match[1] : null;
  }

  function currentSearch() {
    try { return String(location.pathname || '') + String(location.search || ''); } catch (e) { return '/'; }
  }

  function onWatchPage() {
    try { return WATCH_RE.test(String(location.pathname || '')); } catch (e) { return false; }
  }

  // ===========================================================================
  // Styles
  // ===========================================================================

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) { return; }
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      // Keep the page from jumping underneath the pinned card.
      'html.' + HTML_CLASS + ' { scroll-padding-bottom: 0 !important; }',
      // Full-screen watch view: YouTube's own `.player-container.sticky-player` rule pins the
      // body-level player with position:fixed, so the video stays at the top while the title
      // and comments scroll underneath. Restore YouTube's base in-flow geometry (absolute at
      // the 48px header) and neutralise the inline top/height/transform it writes on scroll,
      // so the player scrolls away with the page. The card and Shorts keep their own pinning.
      'html:not(.' + HTML_CLASS + ') body:not(.page-shorts) #' + PLAYER_CONTAINER_ID + '.sticky-player {',
      '  position: absolute !important;',
      '  top: 48px !important;',
      '  left: 0 !important;',
      '  right: 0 !important;',
      '  bottom: auto !important;',
      '  height: auto !important;',
      '  max-height: none !important;',
      '  transform: none !important;',
      '  transition: none !important;',
      '  z-index: 2 !important;',
      '}',
      'html:not(.' + HTML_CLASS + ') body:not(.page-shorts) #' + PLAYER_CONTAINER_ID + '.sticky-player.header-in-player {',
      '  top: 0 !important;',
      '}',
      // Watch-next chips ("All / From channel / Related / For you"): the outer
      // ytm-related-chip-cloud-renderer is sticky (height:0, hidden) and YouTube adds
      // `chips-fixed-positioning` + `chips-visible` to it (plus `slot-open` on
      // .related-chips-slot-wrapper) to float the row over the page as it scrolls. Put it
      // back in the normal flow, always visible, in the full-screen watch view so it scrolls
      // away with the player/description/comments. Card and Shorts keep their own behaviour.
      'html:not(.' + HTML_CLASS + ') body:not(.page-shorts) ytm-related-chip-cloud-renderer {',
      '  position: static !important;',
      '  top: auto !important;',
      '  right: auto !important;',
      '  bottom: auto !important;',
      '  left: auto !important;',
      '  height: auto !important;',
      '  opacity: 1 !important;',
      '  pointer-events: auto !important;',
      '  transform: none !important;',
      '  transition: none !important;',
      '  z-index: auto !important;',
      '}',
      'html:not(.' + HTML_CLASS + ') body:not(.page-shorts) .related-chips-slot-wrapper,',
      'html:not(.' + HTML_CLASS + ') body:not(.page-shorts) .related-chips-slot-wrapper.slot-open {',
      '  transform: none !important;',
      '  transition: none !important;',
      '}',
      // Stage 2 native card: the watch web view itself is resized by Swift to the card frame,
      // so the page viewport is already card-sized. The player container simply fills it.
      'html.' + HTML_CLASS + ', html.' + HTML_CLASS + ' body {',
      '  margin: 0 !important; padding: 0 !important; overflow: hidden !important;',
      '  width: 100% !important; height: 100% !important; background: #000 !important;',
      '}',
      'html.' + HTML_CLASS + ' #' + PLAYER_CONTAINER_ID + ' {',
      '  position: fixed !important;',
      '  left: 0 !important;',
      '  top: 0 !important;',
      '  right: auto !important;',
      '  bottom: auto !important;',
      '  width: 100vw !important;',
      '  height: 100vh !important;',
      '  min-width: 0 !important;',
      '  max-width: none !important;',
      '  margin: 0 !important;',
      '  padding: 0 !important;',
      '  transform: none !important;',
      '  z-index: 2147482000 !important;',
      '  border-radius: 0 !important;',
      '  overflow: hidden !important;',
      '  box-shadow: none !important;',
      '  background: #000 !important;',
      '  display: block !important;',
      '  visibility: visible !important;',
      '  opacity: 1 !important;',
      '  pointer-events: auto !important;',
      '  will-change: auto !important;',
      '}',
      // The player fills the card viewport edge to edge.
      'html.' + HTML_CLASS + ' #' + PLAYER_CONTAINER_ID + ' #movie_player,',
      'html.' + HTML_CLASS + ' #' + PLAYER_CONTAINER_ID + ' .html5-video-player {',
      '  width: 100% !important;',
      '  height: 100% !important;',
      '  aspect-ratio: auto !important;',
      '  position: absolute !important;',
      '  top: 0 !important;',
      '  left: 0 !important;',
      '  display: block !important;',
      '  visibility: visible !important;',
      '  opacity: 1 !important;',
      '}',
      'html.' + HTML_CLASS + ' #' + PLAYER_CONTAINER_ID + ' video.html5-main-video,',
      'html.' + HTML_CLASS + ' #' + PLAYER_CONTAINER_ID + ' video {',
      '  visibility: visible !important;',
      '  opacity: 1 !important;',
      '}',
      // YouTube's own miniplayer UI sits inside the card; keep its close/expand reachable.
      'html.' + HTML_CLASS + ' ' + MINI_UI_SELECTOR + ' { z-index: 5 !important; }',
      'html.' + HTML_CLASS + ' .ytp-miniplayer-close-button,',
      'html.' + HTML_CLASS + ' .ytp-gated-actions-overlay-miniplayer-close-button,',
      'html.' + HTML_CLASS + ' .ytp-miniplayer-expand-watch-page-button {',
      '  display: inline-block !important;',
      '  opacity: 1 !important;',
      '  pointer-events: auto !important;',
      '}',
      // App-style card controls: YouTube's miniplayer look — two big translucent dark circles
      // (pause/play top-left, close top-right) over a clean video. Sized in vh (== card height).
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' {',
      '  position: fixed !important; inset: 0 !important; z-index: 2147483600 !important;',
      '  pointer-events: none !important; display: block !important;',
      '}',
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' button {',
      '  position: absolute !important; top: 3.5vh !important;',
      '  width: 33vh !important; height: 33vh !important; min-width: 0 !important; min-height: 0 !important;',
      '  max-width: none !important; max-height: none !important;',
      '  margin: 0 !important; padding: 0 !important; border: 0 !important; border-radius: 50% !important;',
      '  box-sizing: border-box !important; cursor: pointer !important; pointer-events: auto !important;',
      '  color: #fff !important; background: rgba(0, 0, 0, 0.55) !important;',
      '  display: flex !important; align-items: center !important; justify-content: center !important;',
      '  -webkit-tap-highlight-color: transparent !important; touch-action: manipulation !important;',
      '  transition: background-color 0.12s ease !important;',
      '}',
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' button:active {',
      '  background: rgba(0, 0, 0, 0.72) !important;',
      '}',
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' button.onlyu-mini-pause { left: 3.5vh !important; right: auto !important; }',
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' button.onlyu-mini-close { right: 3.5vh !important; left: auto !important; }',
      'html.' + HTML_CLASS + ' .' + CARD_CONTROLS_CLASS + ' svg {',
      '  width: 78% !important; height: 78% !important; display: block !important; pointer-events: none !important;',
      '}',
      // Keep YouTube's own player overlays out of the card while it is active.
      'html.' + HTML_CLASS + ' #movie_player .ytp-chrome-top,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-chrome-bottom,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-gradient-top,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-gradient-bottom,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-progress-bar-container,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-pause-overlay,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-title,',
      'html.' + HTML_CLASS + ' #movie_player .ytp-chapter-container,',
      // Mobile watch page chrome + Onlyu's top-controls portal + any YouTube miniplayer UI:
      // in card mode the card is just the video and our two buttons.
      'html.' + HTML_CLASS + ' #player-control-overlay,',
      'html.' + HTML_CLASS + ' .player-controls-content,',
      'html.' + HTML_CLASS + ' .player-controls-background,',
      'html.' + HTML_CLASS + ' .player-controls-background-container,',
      'html.' + HTML_CLASS + ' .player-controls-top,',
      'html.' + HTML_CLASS + ' .player-controls-top-right,',
      'html.' + HTML_CLASS + ' player-top-controls,',
      'html.' + HTML_CLASS + ' .ytwPlayerTopControlsHost,',
      'html.' + HTML_CLASS + ' .ytp-miniplayer-ui,',
      'html.' + HTML_CLASS + ' .ytp-popup,',
      'html.' + HTML_CLASS + ' .ytp-settings-menu,',
      'html.' + HTML_CLASS + ' .ytp-gradient-top,',
      'html.' + HTML_CLASS + ' .ytp-gradient-bottom,',
      'html.' + HTML_CLASS + ' .ytp-pause-overlay {',
      '  display: none !important; visibility: hidden !important; opacity: 0 !important;',
      '  pointer-events: none !important;',
      '}',
      // Beat fullscreen.js's `:has()` / portal rules (higher specificity + later stylesheet).
      'html.' + HTML_CLASS + '.onlyu-controls .player-controls-content:has(> [data-onlyu-top-controls="1"]),',
      'html.' + HTML_CLASS + '.onlyu-controls[data-onlyu-playback-controls] .player-controls-content:has(> [data-onlyu-top-controls="1"]) {',
      '  display: none !important; visibility: hidden !important; opacity: 0 !important;',
      '  pointer-events: none !important;',
      '}',
      'html.' + HTML_CLASS + '.onlyu-controls [data-onlyu-top-controls="1"],',
      'html.' + HTML_CLASS + '.onlyu-controls [data-onlyu-top-controls="1"] > [data-onlyu-top-kind] {',
      '  display: none !important; visibility: hidden !important; opacity: 0 !important;',
      '  pointer-events: none !important;',
      '}',
      // Safety net: any direct sibling overlay of the video container stays out of the card.
      'html.' + HTML_CLASS + ' #movie_player .html5-video-container ~ * {',
      '  display: none !important; visibility: hidden !important; opacity: 0 !important;',
      '  pointer-events: none !important;',
      '}',
      // The in-player chevron button (enter the miniplayer from the top-left of the video).
      '.onlyu-miniplayer-chevron {',
      '  display: inline-flex !important; align-items: center !important; justify-content: center !important;',
      '  width: 40px !important; height: 40px !important; min-width: 40px !important; padding: 0 !important;',
      '  margin: 0 3px !important; background: rgba(0, 0, 0, 0.38) !important; border: 0 !important;',
      '  border-radius: 50% !important;',
      '  color: #fff !important; vertical-align: middle !important; position: relative !important;',
      '  flex: 0 0 auto !important; box-sizing: border-box !important; cursor: pointer !important;',
      '  -webkit-tap-highlight-color: transparent !important; z-index: 2147483100 !important;',
      '  pointer-events: auto !important; touch-action: manipulation !important;',
      '}',
      '.onlyu-miniplayer-chevron svg { width: 24px !important; height: 24px !important; display: block !important;',
      '  pointer-events: none !important; }',
      '.onlyu-miniplayer-chevron.onlyu-miniplayer-chevron-overlay {',
      '  position: absolute !important; top: 8px !important; left: 8px !important; right: auto !important;',
      '  z-index: 2147483100 !important; background: rgba(0, 0, 0, 0.38) !important;',
      '  border-radius: 50% !important; margin: 0 !important; pointer-events: auto !important;',
      '}',
      // Inside Onlyu's top-controls portal the portal owns the position (inline left/top).
      'html.onlyu-controls [data-onlyu-top-controls="1"] .onlyu-miniplayer-chevron {',
      '  position: absolute !important; margin: 0 !important; background: rgba(0, 0, 0, 0.38) !important;',
      '  z-index: 2 !important; pointer-events: auto !important;',
      '}',
      '.onlyu-miniplayer-chevron[aria-pressed="true"] { opacity: 0.85 !important; }',
      'html.' + HTML_CLASS + ' .onlyu-miniplayer-chevron {',
      '  display: none !important;',
      '}',
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  // ===========================================================================
  // In-player chevron (top-left of the video) — enter the miniplayer with a tap
  // ===========================================================================

  function createChevronIcon() {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('aria-hidden', 'true');
    var path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M5 8.5l7 7 7-7');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', '#fff');
    path.setAttribute('stroke-width', '2.4');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    return svg;
  }

  function chevronButton(player) {
    return document.querySelector('[' + CHEVRON_ATTR + '="1"]');
  }

  // Swallow the whole press on the chevron: YouTube's player listens for taps on the video
  // surface (showing the scrub bar / play-skip controls) and treats anything that bubbles up
  // from a control inside the player as a video tap. Capture-phase handlers stop the press
  // from reaching the player; the click handler itself does the work.
  function swallowChevronPress(event) {
    event.stopPropagation();
    if (event.type !== 'pointerdown' && event.type !== 'touchstart') { return; }
    // No preventDefault: the click must still be synthesised.
  }

  var lastChevronActivation = 0;
  var chevronTouchStart = null;

  function activateChevron(how) {
    var now = Date.now();
    if (now - lastChevronActivation < 350) { return; } // click + touchend for one tap
    lastChevronActivation = now;
    if (state.active) { return; }
    log('info', 'chevron tapped (' + how + ')');
    var answer = enterTouch();
    log('info', 'chevron → miniplayer' + (answer && answer.ok ? '' : ' failed (' + String(answer && answer.reason || 'unknown') + ')'));
  }

  function onChevronClick(event) {
    event.stopPropagation();
    event.preventDefault();
    var target = event.currentTarget;
    if (target && typeof target.blur === 'function') { try { target.blur(); } catch (e) {} }
    activateChevron('click');
  }

  // WebKit sometimes withholds the synthetic click after a press whose events were
  // swallowed in capture phase; a tap (touchend) on the button then activates directly.
  // Small movement tolerance so a scroll gesture starting on the button is not a tap.
  function onChevronTouchStart(event) {
    var touch = event && event.touches && event.touches[0];
    if (!touch) { chevronTouchStart = null; return; }
    chevronTouchStart = { x: touch.clientX, y: touch.clientY, at: Date.now() };
  }

  function onChevronTouchEnd(event) {
    var start = chevronTouchStart;
    chevronTouchStart = null;
    var touch = event && event.changedTouches && event.changedTouches[0];
    if (!start || !touch) { return; }
    if (Date.now() - start.at > 800) { return; }
    var dx = Math.abs(touch.clientX - start.x);
    var dy = Math.abs(touch.clientY - start.y);
    if (dx > 16 || dy > 16) { return; }
    activateChevron('touchend');
  }

  function createChevron(overlay) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'onlyu-miniplayer-chevron' + (overlay ? ' onlyu-miniplayer-chevron-overlay' : '');
    button.setAttribute(CHEVRON_ATTR, '1');
    button.setAttribute('aria-label', 'Minimize player');
    button.setAttribute('title', 'Minimize player');
    button.setAttribute('aria-pressed', 'false');
    button.appendChild(createChevronIcon());
    var pressEvents = ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup'];
    for (var i = 0; i < pressEvents.length; i++) {
      button.addEventListener(pressEvents[i], swallowChevronPress, true);
    }
    button.addEventListener('touchstart', onChevronTouchStart, true);
    button.addEventListener('touchend', onChevronTouchEnd, true);
    button.addEventListener('click', onChevronClick, true);
    return button;
  }

  // Shift an overlapping control along X using the independent `translate` property (the same
  // trick fullscreen.js uses for the PiP button; the X translates add up without fighting).
  var shiftMemo = typeof WeakMap === 'function' ? new WeakMap() : null;
  function shiftControl(el, dx) {
    if (!el || dx <= 0) { return false; }
    try {
      var entry = shiftMemo ? shiftMemo.get(el) : null;
      if (!entry) {
        entry = { x: 0 };
        if (shiftMemo) { shiftMemo.set(el, entry); }
      }
      entry.x += dx;
      if (el.style && typeof el.style.setProperty === 'function') {
        var existing = el.style.getPropertyValue ? el.style.getPropertyValue('translate') : '';
        // Keep any vertical part (none today) and only adjust the horizontal one.
        el.style.setProperty('translate', entry.x + 'px 0', 'important');
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function chevronRect(el) {
    try {
      var rect = el.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) { return rect; }
    } catch (e) { /* ignore */ }
    return null;
  }

  function isOnlyuOwned(el) {
    if (!el) { return false; }
    try {
      if (el.getAttribute && (el.getAttribute('data-onlyu-pip-button') === '1' || el.getAttribute(CHEVRON_ATTR) === '1')) { return true; }
      var cls = String((el.getAttribute && el.getAttribute('class')) || el.className || '');
      if (/\bonlyu-pip-button\b|\bonlyu-miniplayer-chevron\b|\bonlyu-miniplayer-controls\b|\bonlyu-mini-pause\b|\bonlyu-mini-close\b/.test(cls)) { return true; }
      if (el.closest && el.closest('[data-onlyu-pip-button="1"], [data-onlyu-miniplayer-chevron="1"], .onlyu-miniplayer-controls')) { return true; }
    } catch (e) {}
    return false;
  }

  // Hollow a spot at the top-left of the player for the chevron: any visible control sharing
  // its row and overlapping it is shifted right by the overlap + a gap.
  function layoutChevron(button) {
    if (!button) { return; }
    var rect = chevronRect(button);
    if (!rect) { return; }
    var player = getMainPlayer();
    if (!player) { return; }
    var scope = player;
    var all;
    try { all = scope.querySelectorAll('button, [role="button"], [class*="autonav"], [class*="autoplay"], yt-button-shape, label'); } catch (e) { all = []; }
    var candidates = [];
    var gap = 8;
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!el || el === button || button.contains && button.contains(el) || (el.contains && el.contains(button))) { continue; }
      // Onlyu's own controls (the PiP button, the card controls) are not YouTube controls.
      if (isOnlyuOwned(el)) { continue; }
      var tag = String(el.tagName || '').toUpperCase();
      if (tag === 'VIDEO' || tag === 'CANVAS' || tag === 'IMG') { continue; }
      if (!isVisible(el)) { continue; }
      var r = chevronRect(el);
      if (!r || r.width > 160 || r.height > 90) { continue; }
      if (!(r.bottom > rect.top && r.top < rect.bottom)) { continue; }
      if (r.right <= rect.right + gap) { continue; } // only controls at or left of us would collide
      if (r.left >= rect.right + gap - 0.5) { continue; } // already clear
      candidates.push({ el: el, rect: r });
    }
    var outer = candidates.filter(function (c) {
      for (var k = 0; k < candidates.length; k++) {
        if (candidates[k].el !== c.el && candidates[k].el.contains && candidates[k].el.contains(c.el)) { return false; }
      }
      return true;
    });
    outer.sort(function (a, b) { return a.rect.left - b.rect.left; });
    for (var m = 0; m < outer.length; m++) {
      var c = outer[m];
      var currentLeft = c.rect.left + (shiftMemo && shiftMemo.get(c.el) ? shiftMemo.get(c.el).x : 0);
      var overlap = rect.right + gap - currentLeft;
      if (overlap <= 0.5) { continue; }
      shiftControl(c.el, overlap);
    }
  }

  function removeChevron() {
    var existing = document.querySelectorAll('[' + CHEVRON_ATTR + '="1"]');
    for (var i = 0; i < existing.length; i++) {
      try { existing[i].parentNode.removeChild(existing[i]); } catch (e) { /* ignore */ }
    }
  }

  function appLeaving() {
    try {
      var bg = window.__onlyuBg;
      return !!(bg && typeof bg.isLeaving === 'function' && bg.isLeaving());
    } catch (e) { return false; }
  }

  function ensureChevron() {
    if (state.active) {
      removeChevron();
      return;
    }
    if (!onWatchPage()) {
      removeChevron();
      return;
    }
    if (appLeaving()) { return; }
    var player = getMainPlayer();
    if (!player) { return; }
    ensureStyle();

    var button = chevronButton(player);
    var layer = topLayer(player);
    if (layer) {
      // Onlyu's top-controls portal (fullscreen.js): autoplay / CC / settings are moved into
      // it and the chevron is one of its children, positioned over the top-left of the
      // video by fullscreen.js. Append it once, then nudge the portal to place it.
      var needsPlacing = false;
      if (!button) {
        button = createChevron(false);
        button.className = 'onlyu-miniplayer-chevron';
        try { layer.appendChild(button); } catch (e) {}
        needsPlacing = true;
      } else if (button.parentNode !== layer) {
        try { layer.appendChild(button); button.className = 'onlyu-miniplayer-chevron'; } catch (e) {}
        needsPlacing = true;
      }
      reportChevron(button, 'portal');
      // fullscreen.js tags each control it places; a placed chevron needs no nudge.
      if (!button.getAttribute('data-onlyu-top-x')) { needsPlacing = true; }
      var top = window.__onlyuTopControls;
      if (needsPlacing && top && typeof top.place === 'function') {
        try { top.place(); } catch (e) {}
        schedule(function () { try { top.place(); } catch (e) {} }, 80);
      }
      return;
    }
    var anchor = findTopLeftAnchor(player);
    if (!button) {
      button = createChevron(!anchor);
      if (anchor && anchor.parentNode && typeof anchor.parentNode.insertBefore === 'function') {
        try {
          anchor.parentNode.insertBefore(button, anchor);
        } catch (e) {
          button.className += ' onlyu-miniplayer-chevron-overlay';
          player.appendChild(button);
        }
      } else if (anchor && anchor.parentNode) {
        // Fixture / exotic DOM without insertBefore: append to the row, which is still in the
        // top row rather than the player root.
        button.className += ' onlyu-miniplayer-chevron-overlay';
        anchor.parentNode.appendChild(button);
      } else {
        button.className += ' onlyu-miniplayer-chevron-overlay';
        try { player.appendChild(button); } catch (e) { return; }
      }
    }
    try { layoutChevron(button); } catch (e) { /* ignore */ }
    schedule(function () { try { layoutChevron(button); } catch (e) { /* ignore */ } }, 250);
    reportChevron(button, 'row');
  }

  // Onlyu's top-controls portal, if fullscreen.js has installed it. It lives in the player's
  // overlay (`.player-controls-content` → `#player-container-id`), which is not always a
  // descendant of #movie_player, so accept it under the player container as well.
  function topLayer(player) {
    try {
      var layer = document.querySelector('[data-onlyu-top-controls="1"]');
      if (!layer) { return null; }
      var container = playerContainer();
      if (player && player.contains && player.contains(layer)) { return layer; }
      if (container && container.contains && container.contains(layer)) { return layer; }
      if (layer.closest && layer.closest('#player-control-overlay')) { return layer; }
    } catch (e) {}
    return null;
  }

  // Diagnostics: where the chevron ended up and whether a press there reaches it.
  function reportChevron(button, where) {
    try {
      if (!button || !button.getBoundingClientRect) { return; }
      var r = button.getBoundingClientRect();
      if (!r || !r.width || !r.height) { return; }
      if (window.__onlyuTopControls && typeof window.__onlyuTopControls.hitTest === 'function') { return; } // fullscreen.js already does the hit test
      log('debug', 'chevron placed (' + where + ') rect=' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
    } catch (e) {}
  }

  // The first control in the player's top bar. YouTube's mobile watch page draws its top
  // controls (autoplay toggle, CC, gear) as custom elements in a row; the chevron goes before
  // the first of them, so the row reflows and nothing sits on top of anything else.
  function findTopLeftAnchor(player) {
    var scope = player;
    var all;
    try { all = scope.querySelectorAll('button, [role="button"], [class*="autonav"], [class*="autoplay"], yt-button-shape, label'); } catch (e) { all = []; }
    var best = null;
    var pr = playerRect(player);
    if (!pr) { return null; }
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!el || el.hasAttribute && el.hasAttribute(CHEVRON_ATTR)) { continue; }
      if (el.closest && el.closest('[' + CHEVRON_ATTR + '="1"], .onlyu-miniplayer-controls')) { continue; }
      if (!isVisible(el)) { continue; }
      var r = chevronRect(el);
      if (!r || r.width > 160 || r.height > 90) { continue; }
      // Top band of the player only (top ~40% of the video), and anything that is left of centre.
      if (r.top > pr.top + Math.min(pr.height * 0.4, 120)) { continue; }
      if (r.left > pr.left + pr.width * 0.45) { continue; }
      if (!best || r.left < best.rect.left) { best = { el: el, rect: r }; }
    }
    return best ? best.el : null;
  }

  // ===========================================================================
  // In-card controls (app style: big round play/pause and close over the video)
  // ===========================================================================

  function createPlayIcon(playing) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('aria-hidden', 'true');
    if (playing) {
      var a = document.createElementNS(ns, 'rect');
      a.setAttribute('x', '6'); a.setAttribute('y', '4'); a.setAttribute('width', '4.6'); a.setAttribute('height', '16');
      a.setAttribute('rx', '1.4'); a.setAttribute('fill', '#fff');
      var b = document.createElementNS(ns, 'rect');
      b.setAttribute('x', '13.4'); b.setAttribute('y', '4'); b.setAttribute('width', '4.6'); b.setAttribute('height', '16');
      b.setAttribute('rx', '1.4'); b.setAttribute('fill', '#fff');
      svg.appendChild(a); svg.appendChild(b);
    } else {
      var tri = document.createElementNS(ns, 'path');
      tri.setAttribute('d', 'M7.5 4.5v15L20 12z');
      tri.setAttribute('fill', '#fff');
      svg.appendChild(tri);
    }
    return svg;
  }

  function createCloseIcon() {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('aria-hidden', 'true');
    var path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M5.5 5.5l13 13M18.5 5.5l-13 13');
    path.setAttribute('stroke', '#fff');
    path.setAttribute('stroke-width', '2.4');
    path.setAttribute('stroke-linecap', 'round');
    svg.appendChild(path);
    return svg;
  }

  // The card owns a specific player/video pair captured at enter (and refreshed by applyCard).
  // Prefer those tracked nodes: getMainPlayer()'s selectors depend on YouTube's classes
  // (sticky-player, ytm-watch, …) and can stop matching while the card is up.
  function cardPlayerNode() {
    if (state.cardPlayer && isInDocument(state.cardPlayer)) { return state.cardPlayer; }
    return getMainPlayer();
  }

  function cardVideoNode(player) {
    if (state.cardVideo && isInDocument(state.cardVideo)) { return state.cardVideo; }
    var video = getMainVideo(player || cardPlayerNode());
    if (video) { state.cardVideo = video; }
    return video;
  }

  // Snapshot of the card's playback state. The <video> is authoritative when present
  // (!paused && !ended); the player state is the fallback if no video node can be found.
  function cardPlaybackInfo() {
    var player = cardPlayerNode();
    var video = cardVideoNode(player);
    var playerState = null;
    try {
      if (player && typeof player.getPlayerState === 'function') { playerState = player.getPlayerState(); }
    } catch (e) { /* ignore */ }
    var playing;
    if (video) {
      playing = !video.paused && !video.ended;
    } else {
      playing = playerState === 1 || playerState === 3;
    }
    return {
      player: player,
      video: video,
      playerState: playerState,
      playing: !!playing,
      videoPaused: video ? !!video.paused : null,
      videoEnded: video ? !!video.ended : null,
    };
  }

  function cardPlaying() {
    return cardPlaybackInfo().playing;
  }

  function toggleCardPlayback(event) {
    if (event) { event.stopPropagation(); event.preventDefault(); }
    var info = cardPlaybackInfo();
    var player = info.player;
    var video = info.video;
    if (!video && !player) { return; }
    if (info.playing) {
      try { if (player && typeof player.pauseVideo === 'function') { player.pauseVideo(); } } catch (e) {}
      try { if (video && video.pause) { video.pause(); } } catch (e) {}
    } else {
      try { if (player && typeof player.playVideo === 'function') { player.playVideo(); } } catch (e) {}
      try { if (video && video.play) { video.play(); } } catch (e) {}
    }
    updateCardControls();
    schedule(function () { updateCardControls(); }, 80);
    schedule(function () { updateCardControls(); }, 400);
  }

  // Last rendered glyph state: 'true' = showing the pause icon (video playing), 'false' = play icon.
  var pauseGlyphState = null;

  function updateCardControls() {
    var wrap = document.querySelector('.' + CARD_CONTROLS_CLASS);
    if (!wrap) { return; }
    var button = wrap.querySelector('button.onlyu-mini-pause');
    if (!button) { return; }
    var info = cardPlaybackInfo();
    var playing = info.playing;
    var want = playing ? 'true' : 'false';
    // data-playing tracks the last rendered glyph: 'true' means the pause glyph is showing.
    if (pauseGlyphState === want) { return; }
    pauseGlyphState = want;
    button.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    button.setAttribute('title', playing ? 'Pause' : 'Play');
    try {
      while (button.firstChild) { button.removeChild(button.firstChild); }
      button.appendChild(createPlayIcon(playing));
    } catch (e) { /* ignore */ }
    log('info', 'card button → ' + (playing ? 'pause' : 'play') +
      ' (video=' + (info.video ? '1' : '0') +
      ' paused=' + (info.videoPaused === null ? '-' : (info.videoPaused ? '1' : '0')) +
      ' ended=' + (info.videoEnded === null ? '-' : (info.videoEnded ? '1' : '0')) +
      ' playerState=' + (info.playerState === null ? '-' : String(info.playerState)) + ')');
  }

  function removeCardControls() {
    var existing = document.querySelectorAll('.' + CARD_CONTROLS_CLASS + ', ' + CARD_TOUCH_CLASS);

    for (var i = 0; i < existing.length; i++) {
      try { existing[i].parentNode.removeChild(existing[i]); } catch (e) { /* ignore */ }
    }
    pauseGlyphState = null;
  }

  var mediaEventsBound = false;

  // Card controls are always ours: two big round buttons over a clean video. They live in a
  // fixed body-level layer (above the player and YouTube's overlay stacking contexts) and tap
  // anywhere else on the card expands it.
  function ensureCardControls(player) {
    if (!state.active || !player || !document.documentElement.classList.contains(HTML_CLASS)) { return; }
    if (document.querySelector('.' + CARD_CONTROLS_CLASS)) {
      updateCardControls();
      return;
    }
    try {
      var wrap = document.createElement('div');
      wrap.className = CARD_CONTROLS_CLASS;
      var pause = document.createElement('button');
      pause.type = 'button';
      pause.className = 'onlyu-mini-pause';
      pause.setAttribute('aria-label', 'Pause');
      // Glyph is rendered from actual playback state below (never hardcoded).
      pauseGlyphState = null;
      pause.addEventListener('click', toggleCardPlayback, true);
      var close = document.createElement('button');
      close.type = 'button';
      close.className = 'onlyu-mini-close';
      close.setAttribute('aria-label', 'Close');
      close.appendChild(createCloseIcon());
      close.addEventListener('click', function (event) {
        event.stopPropagation();
        event.preventDefault();
        closeMiniplayer('card-close');
      }, true);
      wrap.appendChild(pause);
      wrap.appendChild(close);
      // Keep the glyph in sync with the card's video (including a video element YouTube swaps
      // in). Document-level capture listeners catch events from any current player video.
      if (!mediaEventsBound) {
        mediaEventsBound = true;
        var sync = function () { if (state.active) { schedule(updateCardControls, 60); } };
        try {
          document.addEventListener('play', sync, true);
          document.addEventListener('playing', sync, true);
          document.addEventListener('pause', sync, true);
          document.addEventListener('ended', sync, true);
        } catch (e) { /* ignore */ }
      }
      (document.body || document.documentElement).appendChild(wrap);
      updateCardControls();
    } catch (e) { /* ignore */ }
  }

  // ===========================================================================
  // Tap the card body to expand — window-capture detector
  // ===========================================================================
  // Why not a transparent div inside the player: the `.onlyu-miniplayer-tap` overlay lived in
  // #movie_player's stacking context, below YouTube's `#player-control-overlay` touch surface
  // (`div.player-controls-background`) in the card, so taps on the card body were consumed by
  // YouTube before reaching it. A capture-phase listener on window runs first. It only reacts
  // while the card is active, ignores any tap whose target is a control (so autoplay / CC /
  // gear / pause / close / menus keep their own behaviour untouched — no stopPropagation or
  // preventDefault on those), and calls expand() for a tap on the card body.
  var CARD_TAP_MOVE_LIMIT = 12;
  var CARD_TAP_MAX_MS = 600;
  var CARD_TAP_CLICK_GRACE_MS = 700;
  var cardTap = null;            // { source, id, x, y, at } for the press in progress
  var lastCardTapGestureAt = 0;  // dedupes pointer/touch + the synthetic click
  var lastCardTapLogAt = 0;
  var CARD_INTERACTIVE_TAGS = {
    BUTTON: 1, A: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1, LABEL: 1, SUMMARY: 1,
    'YT-BUTTON-SHAPE': 1, 'YTM-BUTTON': 1, 'YTM-SETTINGS-BUTTON': 1,
    'YT-CLOSED-CAPTIONS-TOGGLE-BUTTON': 1, 'YTM-CLOSED-CAPTIONING-BUTTON': 1,
    'TP-YT-PAPER-DIALOG': 1, 'TP-YT-PAPER-MENU': 1
  };
  var CARD_INTERACTIVE_ROLES = {
    button: 1, menu: 1, menuitem: 1, menuitemradio: 1, menuitemcheckbox: 1,
    tab: 1, slider: 1, switch: 1, option: 1
  };
  var CARD_CONTROL_CLASS_RE = /\b(onlyu-pip-button|onlyu-miniplayer-chevron|onlyu-miniplayer-controls|onlyu-mini-pause|onlyu-mini-close|ytp-miniplayer-ui|ytp-miniplayer-close-button|ytp-miniplayer-expand-watch-page-button|ytp-popup|ytp-settings-menu|ytp-panel-menu|ytp-panel|ytp-menuitem|ytp-play-button|ytp-pause-overlay|ytp-subtitles-button|ytp-settings-button)\b/;

  function describeTapNode(el) {
    if (!el) { return 'none'; }
    try {
      var tag = String(el.tagName || '?').toLowerCase();
      var cls = String((el.getAttribute && el.getAttribute('class')) || el.className || '').trim();
      return tag + (cls ? '.' + cls.split(/\s+/).slice(0, 2).join('.') : '');
    } catch (e) { return '?'; }
  }

  // True when the tap landed on a control (or inside one, or inside an open menu/dialog): such
  // taps must pass through to YouTube/Onlyu untouched. Walks up the DOM itself (no closest()
  // selector list) so custom elements, moved YouTube buttons and Onlyu's own buttons are all
  // recognised the same way.
  function isCardControl(target) {
    var node = target;
    for (var depth = 0; node && node.nodeType === 1 && depth < 32; depth++) {
      var tag = String(node.tagName || '').toUpperCase();
      if (CARD_INTERACTIVE_TAGS[tag]) { return true; }
      if (node.getAttribute) {
        if (node.getAttribute('data-onlyu-top-kind') !== null) { return true; }
        if (node.getAttribute('data-onlyu-pip-button') === '1') { return true; }
        if (node.getAttribute(CHEVRON_ATTR) === '1') { return true; }
        var role = String(node.getAttribute('role') || '').toLowerCase();
        if (role && CARD_INTERACTIVE_ROLES[role]) { return true; }
        var editable = node.getAttribute('contenteditable');
        if (editable !== null && editable !== 'false') { return true; }
      }
      var cls = String((node.getAttribute && node.getAttribute('class')) || node.className || '');
      if (cls && CARD_CONTROL_CLASS_RE.test(cls)) { return true; }
      node = node.parentNode;
    }
    return false;
  }

  // A visible YouTube menu / settings sheet is open over the card: taps there belong to the
  // menu (or dismiss it), not to expand.
  function hasOpenCardMenu() {
    try {
      var menus = document.querySelectorAll('.ytp-popup, .ytp-settings-menu, tp-yt-paper-dialog, [role="menu"]');
      for (var i = 0; i < menus.length; i++) {
        if (isVisible(menus[i])) { return true; }
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function pointInCard(x, y) {
    if (typeof x !== 'number' || typeof y !== 'number' || isNaN(x) || isNaN(y)) { return false; }
    var player = state.cardPlayer || getMainPlayer();
    var rect = playerRect(player);
    if (rect) {
      return x >= rect.left - 2 && x <= rect.left + rect.width + 2 &&
             y >= rect.top - 2 && y <= rect.top + rect.height + 2;
    }
    var w = (window.innerWidth || 0);
    var h = (window.innerHeight || 0);
    return w > 0 && h > 0 && x >= -2 && x <= w + 2 && y >= -2 && y <= h + 2;
  }

  // Native card drag. The end is followed by a short grace for late touch events.
  var CARD_DRAG_GRACE_MS = 400;
  var CARD_DRAG_TIMEOUT_MS = 10000;
  var cardDragging = false;
  var cardDragGraceUntil = 0;
  var cardDragTimer = null;

  function clearCardDrag() {
    if (cardDragTimer) { clearTimeout(cardDragTimer); cardDragTimer = null; }
    cardDragging = false;
    cardDragGraceUntil = 0;
  }

  function setDragging(on) {
    var wasDragging = cardDragging;
    clearCardDrag();
    if (on) {
      cardTap = null;
      cardDragging = true;
      cardDragTimer = setTimeout(clearCardDrag, CARD_DRAG_TIMEOUT_MS);
    } else if (wasDragging) {
      cardDragGraceUntil = Date.now() + CARD_DRAG_GRACE_MS;
    }
  }

  function isCardDragBlocked() {
    return cardDragging || Date.now() < cardDragGraceUntil;
  }

  function handleCardTap(event, x, y, how) {
    if (!state.active || isCardDragBlocked()) { return false; }
    var target = event && (event.target || event.srcElement);
    var now = Date.now();
    if (isCardControl(target) || hasOpenCardMenu()) {
      if (now - lastCardTapLogAt > 1000) {
        lastCardTapLogAt = now;
        log('debug', 'card tap ignored (' + how + ' control=' + describeTapNode(target) + ')');
      }
      return false;
    }
    if (!pointInCard(x, y)) { return false; }
    // This tap is ours: keep YouTube's player tap surface from also reacting while the web
    // view grows back to full screen. Control taps never reach this branch.
    try { event.stopPropagation(); } catch (e) {}
    try { event.preventDefault(); } catch (e) {}
    lastCardTapLogAt = now;
    log('info', 'card tap expand (' + how + ')');
    expand('card-tap');
    return true;
  }

  function onCardPointerDown(event) {
    if (!state.active) { cardTap = null; return; }
    if (event.isPrimary === false) { cardTap = null; return; }
    if (typeof event.button === 'number' && event.button !== 0) { cardTap = null; return; }
    cardTap = { source: 'pointer', id: event.pointerId, x: event.clientX, y: event.clientY, at: Date.now() };
  }

  function onCardPointerUp(event) {
    var start = cardTap;
    if (!start || start.source !== 'pointer') { return; }
    cardTap = null;
    if (event.pointerId !== undefined && start.id !== undefined && event.pointerId !== start.id) { return; }
    if (Date.now() - start.at > CARD_TAP_MAX_MS) { return; }
    if (Math.abs(event.clientX - start.x) > CARD_TAP_MOVE_LIMIT) { return; }
    if (Math.abs(event.clientY - start.y) > CARD_TAP_MOVE_LIMIT) { return; }
    lastCardTapGestureAt = Date.now();
    handleCardTap(event, event.clientX, event.clientY, 'pointerup');
  }

  function onCardPointerCancel() { cardTap = null; }

  // Touch fallback for WebKit builds / harnesses where PointerEvent is unavailable. Ignored
  // when a pointer gesture already owns the press (pointerdown fires before touchstart).
  function onCardTouchStart(event) {
    if (!state.active) { cardTap = null; return; }
    if (cardTap && cardTap.source === 'pointer') { return; }
    var touches = event && event.touches;
    if (!touches || touches.length !== 1) { cardTap = null; return; }
    var touch = touches[0];
    cardTap = { source: 'touch', id: touch.identifier, x: touch.clientX, y: touch.clientY, at: Date.now() };
  }

  function onCardTouchEnd(event) {
    var start = cardTap;
    if (!start || start.source !== 'touch') { return; }
    cardTap = null;
    var touch = event && event.changedTouches && event.changedTouches[0];
    if (!touch) { return; }
    if (start.id !== undefined && touch.identifier !== undefined && touch.identifier !== start.id) { return; }
    if (Date.now() - start.at > CARD_TAP_MAX_MS) { return; }
    if (Math.abs(touch.clientX - start.x) > CARD_TAP_MOVE_LIMIT) { return; }
    if (Math.abs(touch.clientY - start.y) > CARD_TAP_MOVE_LIMIT) { return; }
    lastCardTapGestureAt = Date.now();
    handleCardTap(event, touch.clientX, touch.clientY, 'touchend');
  }

  function onCardTapCancel() { cardTap = null; }

  // Mouse/accessibility/synthetic-click path when no pointer/touch sequence preceded it.
  function onCardClick(event) {
    if (!state.active) { return; }
    if (isCardDragBlocked()) {
      // Window capture runs first, so this also stops the card's Pause and Close.
      try { event.stopPropagation(); } catch (e) {}
      try { event.preventDefault(); } catch (e) {}
      return;
    }
    if (Date.now() - lastCardTapGestureAt < CARD_TAP_CLICK_GRACE_MS) { return; }
    lastCardTapGestureAt = Date.now();
    handleCardTap(event, event.clientX, event.clientY, 'click');
  }

  function installCardTap() {
    try {
      window.addEventListener('pointerdown', onCardPointerDown, true);
      window.addEventListener('pointerup', onCardPointerUp, true);
      window.addEventListener('pointercancel', onCardPointerCancel, true);
      window.addEventListener('touchstart', onCardTouchStart, { capture: true, passive: true });
      window.addEventListener('touchend', onCardTouchEnd, { capture: true, passive: false });
      window.addEventListener('touchcancel', onCardTapCancel, { capture: true, passive: true });
      window.addEventListener('click', onCardClick, true);
    } catch (e) { /* ignore */ }
  }

  // ===========================================================================
  // Player commands
  // ===========================================================================

  function setMinimized(player, value) {
    var ok = false;
    try {
      if (player && typeof player.setMinimized === 'function') {
        player.setMinimized(!!value);
        ok = true;
      }
    } catch (e) {
      log('warn', 'setMinimized(' + value + ') threw: ' + e);
    }
    return ok;
  }

  function setActiveMiniplayer(player, value) {
    try {
      if (player && typeof player.setActiveMiniplayer === 'function') {
        player.setActiveMiniplayer(!!value);
      }
    } catch (e) { /* optional API */ }
  }

  // ===========================================================================
  // SPA navigation helpers (return to browse on minimize, expand in place)
  // ===========================================================================

  function isWatchHref(href) {
    return WATCH_RE.test(String(href || '').split('?')[0]);
  }

  // Navigate inside YouTube's SPA with a synthetic anchor (the same mechanism queue-bridge.js
  // uses). Returns false when there is no anchor click (fixtures / exotic DOMs).
  function navigateSpa(href, label) {
    try {
      var anchor = document.createElement('a');
      anchor.setAttribute('href', href);
      anchor.textContent = 'open';
      anchor.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
      document.body.appendChild(anchor);
      schedule(function () { try { if (anchor.parentNode) { anchor.parentNode.removeChild(anchor); } } catch (e) { /* ignore */ } }, 1500);
      if (typeof anchor.click === 'function') {
        anchor.click();
        return true;
      }
      log('debug', 'spa nav unavailable (' + String(label || '') + ')');
      return false;
    } catch (e) {
      try { location.href = href; return true; } catch (e2) { return false; }
    }
  }

  function rememberBrowse() {
    if (onWatchPage()) { return; }
    browseMemo = { href: currentSearch(), scrollY: window.scrollY || 0 };
  }

  // Where minimizing should land: the browse page the watch page was opened from, else home.
  function chooseReturnTarget() {
    if (browseMemo && browseMemo.href && !isWatchHref(browseMemo.href)) {
      return {
        href: browseMemo.href,
        scrollY: browseMemo.scrollY || 0,
        fromHistory: watchDepth === 1,
      };
    }
    return { href: '/', scrollY: 0, fromHistory: false };
  }

  function scheduleScrollRestore(y, href) {
    if (!y || y < 1) { restoreScroll = null; return; }
    restoreScroll = { y: y, href: href, tries: 0 };
    schedule(attemptScrollRestore, 80);
  }

  function attemptScrollRestore() {
    var r = restoreScroll;
    if (!r) { return; }
    if (onWatchPage() || currentSearch() !== r.href) { restoreScroll = null; return; }
    try { window.scrollTo(0, r.y); } catch (e) { /* ignore */ }
    r.tries += 1;
    if (r.tries < 5) {
      schedule(attemptScrollRestore, r.tries === 1 ? 160 : 260);
    } else {
      restoreScroll = null;
    }
  }

  function clearScrollRestore() {
    restoreScroll = null;
  }

  // Normalize a link's href attribute to pathname+search for comparison with currentSearch().
  function linkTarget(anchor) {
    try {
      var raw = String(anchor.getAttribute('href') || '').trim();
      if (!raw || raw.charAt(0) === '#' || /^javascript:/i.test(raw)) { return null; }
      var hash = raw.indexOf('#');
      if (hash >= 0) { raw = raw.slice(0, hash); }
      if (/^https?:\/\//i.test(raw)) {
        var url = new URL(raw, location.href);
        if (url.hostname !== location.hostname) { return null; }
        return (String(url.pathname || '/') + String(url.search || '')) || '/';
      }
      if (raw.charAt(0) !== '/') { return null; }
      return raw || '/';
    } catch (e) { return null; }
  }

  function hrefMatches(target, href) {
    if (target === href) { return true; }
    if (href === '/' && target && target.split('?')[0] === '/') { return true; }
    return false;
  }

  function describeEl(el) {
    if (!el) { return '?'; }
    try {
      var tag = String(el.tagName || '?').toLowerCase();
      var cls = String(el.className || '').split(/\s+/).filter(Boolean).slice(0, 2).join('.');
      var title = el.getAttribute && (el.getAttribute('title') || el.getAttribute('aria-label'));
      return tag + (cls ? '.' + cls : '') + (title ? '[' + title + ']' : '');
    } catch (e) { return '?'; }
  }

  function clickElement(el) {
    if (!el) { return false; }
    try {
      if (typeof el.click === 'function') { el.click(); return true; }
    } catch (e) { /* fall through to a dispatched click */ }
    try {
      if (typeof document.createEvent === 'function') {
        var ev = document.createEvent('MouseEvents');
        ev.initEvent('click', true, true);
        el.dispatchEvent(ev);
        return true;
      }
    } catch (e) { /* ignore */ }
    try {
      if (typeof MouseEvent === 'function' && typeof el.dispatchEvent === 'function') {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function isOnlyuNode(el) {
    try {
      if (el.closest && el.closest('[data-onlyu-top-controls="1"], .onlyu-miniplayer-controls, [' + CHEVRON_ATTR + '="1"], .onlyu-pip-button')) { return true; }
    } catch (e) { /* ignore */ }
    return false;
  }

  // Score a candidate in-app control: prefer anchors labelled like tabs/links, inside the
  // bottom pivot bar / header, inside the app.
  function scoreInAppCandidate(el, href) {
    var score = 0;
    var prefers = href === '/'
      ? ['ytm-pivot-bar-renderer', 'ytm-pivot-bar-item-renderer', 'ytm-mobile-topbar-renderer', 'ytm-topbar', 'masthead']
      : [];
    for (var p = 0; p < prefers.length; p++) {
      try {
        if (el.closest && el.closest(prefers[p])) { score += (prefers.length - p) * 2; break; }
      } catch (e) { /* ignore */ }
    }
    try {
      var cls = String(el.className || '');
      if (cls.indexOf('yt-simple-endpoint') >= 0) { score += 2; }
      if (/pivot|tab|logo|topbar|masthead/i.test(cls)) { score += 2; }
      if (el.closest && el.closest('ytm-app, ytd-app, #app')) { score += 3; }
      if (el.getAttribute && (el.getAttribute('title') === 'Home' || el.getAttribute('aria-label') === 'Home')) { score += 4; }
    } catch (e) { /* ignore */ }
    return score;
  }

  // Click YouTube's own visible in-app control for `href`. For home that is the bottom
  // pivot-bar Home tab (often a custom element, not an <a>) or the header logo. The element
  // lives inside the app, so YouTube's router handles it as an SPA navigation, exactly like a
  // user tap — never a document load. Returns true if clicked; logs diagnostics if nothing
  // matched (only for home, the common fallback).
  function clickInAppLink(href) {
    var anchors;
    try { anchors = document.querySelectorAll('a[href]'); } catch (e) { anchors = []; }
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      if (!a || isOnlyuNode(a)) { continue; }
      if (!hrefMatches(linkTarget(a), href)) { continue; }
      if (!isVisible(a)) { continue; }
      var score = scoreInAppCandidate(a, href);
      if (score > bestScore) { best = a; bestScore = score; }
    }

    // Non-anchor controls (home only): pivot-bar tab items, [title="Home"], [aria-label="Home"],
    // header logo and generic tab controls.
    if (href === '/') {
      var controls;
      try {
        controls = document.querySelectorAll('ytm-pivot-bar-item-renderer, ytm-pivot-bar-renderer [role="tab"], [title="Home"], [aria-label="Home"], ytm-mobile-topbar-renderer a, #logo a, header a, [role="tab"]');
      } catch (e) { controls = []; }
      for (var c = 0; c < controls.length; c++) {
        var el = controls[c];
        if (!el || el === best || isOnlyuNode(el)) { continue; }
        if (!isVisible(el)) { continue; }
        // Generic [role="tab"] / header links only count when they clearly say Home.
        var saysHome = false;
        try {
          if (linkTarget(el) && hrefMatches(linkTarget(el), '/')) { saysHome = true; }
          if (el.getAttribute && (el.getAttribute('title') === 'Home' || el.getAttribute('aria-label') === 'Home')) { saysHome = true; }
          if (el.closest && el.closest('ytm-pivot-bar-renderer, ytm-pivot-bar-item-renderer')) { saysHome = true; }
        } catch (e) { /* ignore */ }
        if (!saysHome) { continue; }
        // Click the actual control (anchor / tab / pivot item), not a label or icon inside it.
        var clickTarget = el;
        try {
          if (el.closest) {
            clickTarget = el.closest('a, [role="tab"], button, ytm-pivot-bar-item-renderer') || el;
          }
        } catch (e4) { clickTarget = el; }
        var s = scoreInAppCandidate(clickTarget, '/');
        if (typeof clickTarget.click !== 'function' && typeof clickTarget.dispatchEvent !== 'function') { continue; }
        if (s >= bestScore) { best = clickTarget; bestScore = s; }
      }
    }

    if (best) {
      if (clickElement(best)) {
        log('debug', 'in-app link clicked: ' + describeEl(best) + ' → ' + href);
        return true;
      }
      log('warn', 'in-app link found but not clickable: ' + describeEl(best));
    }

    if (href === '/') {
      // Diagnostics for the next attempt: what does the page actually offer?
      var homeHrefs = 0;
      var sample = [];
      for (var k = 0; k < anchors.length && sample.length < 6; k++) {
        try {
          var t = linkTarget(anchors[k]);
          if (t) { if (hrefMatches(t, '/')) { homeHrefs += 1; } sample.push(t); }
        } catch (e2) { /* ignore */ }
      }
      var pivot = null;
      var pivotVisible = false;
      try {
        pivot = document.querySelector('ytm-pivot-bar-renderer, ytm-pivot-bar-item-renderer');
        if (pivot) { pivotVisible = isVisible(pivot); }
      } catch (e3) { /* ignore */ }
      log('debug', 'no in-app home link: anchors=' + anchors.length + ' homeAnchors=' + homeHrefs +
        ' pivot=' + (pivot ? 'yes' : 'no') + ' pivotVisible=' + (pivotVisible ? 'yes' : 'no') +
        ' hrefs=' + sample.join(','));
    }
    return false;
  }

  function markCardPendingReload() {
    try { window.sessionStorage.setItem('onlyu-mini-active', JSON.stringify({ at: Date.now(), videoId: state.videoId || null })); } catch (e) { /* ignore */ }
  }

  function clearCardPendingReload() {
    try { window.sessionStorage.removeItem('onlyu-mini-active'); } catch (e) { /* ignore */ }
  }

  function checkCardPendingReload() {
    try {
      var raw = window.sessionStorage.getItem('onlyu-mini-active');
      if (!raw) { return; }
      window.sessionStorage.removeItem('onlyu-mini-active');
      var data = JSON.parse(raw);
      var age = Date.now() - (Number(data && data.at) || 0);
      if (age >= 0 && age < 60000) {
        log('warn', 'page reloaded while miniplayer was active (card lost); ' + currentSearch() + ' video=' + String(data && data.videoId || '-'));
      }
    } catch (e) { /* ignore */ }
  }

  // Minimizing from a watch page: send the user back to the browse page behind the card.
  // Playback is untouched — the body-level player container survives the SPA navigation and
  // the card class keeps it pinned. Navigation methods:
  //   - any browse target one history step back (including home `/`): history.back(), whose
  //     popstate YouTube's router handles in-app; falls back to an in-app link after 500 ms
  //   - deep link / no reliable history step: YouTube's own in-app Home link (or matching link),
  //     never a body anchor; if none exists, stay put (keep the card rather than hard-reload).
  function returnToBrowse(source) {
    if (!state.active || state.expanding) { return false; }
    if (!onWatchPage()) { return false; }
    var target = state.returnTo || chooseReturnTarget();
    state.returnTo = target;
    var startHref = currentSearch();
    markCardPendingReload();

    var toHome = function (why) {
      if (!state.active || !onWatchPage()) { return false; }
      if (currentSearch() !== startHref) { return true; } // already moving elsewhere
      var homeScroll = target.href === '/' ? (target.scrollY || 0) : 0;
      var upcoming = { href: '/', scrollY: homeScroll, fromHistory: false };
      // Set the target before clicking: YouTube's router may run synchronously inside click().
      state.returnTo = upcoming;
      if (clickInAppLink('/')) {
        log('info', 'returning to browse / scroll=' + homeScroll + ' via in-app home link (' + why + ')');
        return true;
      }
      state.returnTo = target;
      log('warn', 'returning to browse: no in-app home link found, staying on watch (' + why + ')');
      return false;
    };

    var toMatchingOrHome = function (why) {
      if (!state.active || !onWatchPage()) { return false; }
      if (currentSearch() !== startHref) { return true; } // already moving elsewhere
      if (target.href !== '/' && clickInAppLink(target.href)) {
        log('info', 'returning to browse ' + target.href + ' via in-app link (' + why + ')');
        return true;
      }
      return toHome(why);
    };

    if (target.fromHistory && typeof history !== 'undefined' && typeof history.back === 'function') {
      log('info', 'returning to browse ' + target.href + ' scroll=' + target.scrollY + ' via history.back (' + String(source || '') + ')');
      try { history.back(); } catch (e) { return toMatchingOrHome('history.back threw'); }
      schedule(function () {
        if (!state.active || !onWatchPage()) { return; }
        if (currentSearch() !== startHref) { return; } // moved (or already landed)
        log('info', 'history.back did not leave watch; trying in-app link');
        toMatchingOrHome('history.back fallback');
      }, 500);
      return true;
    }

    // Deep link / no reliable single history step: try the matching in-app link, else home.
    return toMatchingOrHome(String(source || 'enter'));
  }

  // ===========================================================================
  // Card node tracking / visibility (keeps the card alive on browse pages)
  // ===========================================================================

  function isInDocument(el) {
    if (!el) { return false; }
    try {
      var root = document.documentElement || document.body;
      for (var n = el; n; n = n.parentNode) { if (n === root) { return true; } }
    } catch (e) { /* ignore */ }
    return false;
  }

  function playerVideoId(player) {
    try {
      if (player && typeof player.getVideoData === 'function') {
        var data = player.getVideoData();
        if (data && data.video_id) { return String(data.video_id); }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function videoSrc(video) {
    try { return String(video.currentSrc || video.src || ''); } catch (e) { return ''; }
  }

  var cardInlineStyles = [];

  function rememberCardStyle(el, property) {
    if (cardInlineStyles.some(function (entry) { return entry.el === el && entry.property === property; })) { return; }
    var style = el.style;
    cardInlineStyles.push({ el: el, property: property,
      value: style.getPropertyValue(property), priority: style.getPropertyPriority(property) });
  }

  function restoreCardStyles() {
    cardInlineStyles.forEach(function (entry) {
      try {
        if (entry.value) { entry.el.style.setProperty(entry.property, entry.value, entry.priority); }
        else { entry.el.style.removeProperty(entry.property); }
      } catch (e) { /* ignore detached nodes */ }
    });
    cardInlineStyles = [];
  }

  function forceCardVisible(container, player, video) {
    var targets = [container, player, video];
    for (var i = 0; i < targets.length; i++) {
      var el = targets[i];
      if (!el || !el.style || typeof el.style.setProperty !== 'function') { continue; }
      try {
        if (i < 2 && (el === container || el === player)) { rememberCardStyle(el, 'display'); }
        rememberCardStyle(el, 'visibility');
        rememberCardStyle(el, 'opacity');
        if (el === container) { rememberCardStyle(el, 'pointer-events'); }
        if (i < 2 && (el === container || el === player)) { el.style.setProperty('display', 'block', 'important'); }
        el.style.setProperty('visibility', 'visible', 'important');
        el.style.setProperty('opacity', '1', 'important');
        if (el === container) { el.style.setProperty('pointer-events', 'auto', 'important'); }
      } catch (e) { /* ignore */ }
    }
  }

  // Throttled diagnostics while the card is active on a browse page: is the card actually
  // visible after YouTube's home render?
  function logHomeCardState(container, player, video) {
    try {
      var cs = window.getComputedStyle(container) || {};
      var rect = container.getBoundingClientRect ? container.getBoundingClientRect() : null;
      var hitDesc = '-';
      if (rect && rect.width && rect.height) {
        try {
          var hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          if (hit) { hitDesc = describeEl(hit); }
        } catch (e) { /* ignore */ }
      }
      var cls = String(container.className || '');
      log('info', 'card home: display=' + String(cs.display) + ' vis=' + String(cs.visibility) +
        ' op=' + String(cs.opacity) +
        ' rect=' + Math.round(rect ? rect.left : 0) + ',' + Math.round(rect ? rect.top : 0) + ' ' +
        Math.round(rect ? rect.width : 0) + 'x' + Math.round(rect ? rect.height : 0) +
        ' player=' + (player === state.cardPlayer ? 'SAME' : 'REPLACED') +
        ' mainPlayer=' + (getMainPlayer() === state.cardPlayer ? 'tracked' : 'other') +
        ' containerInDoc=' + (isInDocument(state.cardContainer) ? '1' : '0') +
        ' sticky=' + (cls.indexOf('sticky-player') >= 0 ? '1' : '0') +
        ' htmlClass=' + (document.documentElement.classList.contains(HTML_CLASS) ? '1' : '0') +
        ' minimized=' + (isMinimized(player) ? '1' : '0') +
        ' video=' + String(playerVideoId(player) || '-') + ' id=' + String(state.videoId || '-') +
        ' paused=' + (video && video.paused ? '1' : '0') + ' hit=' + hitDesc);
    } catch (e) { /* ignore */ }
  }

  // ===========================================================================
  // Enter / exit
  // ===========================================================================

  /**
   * Enter the miniplayer. Used by the in-player chevron button and by native diagnostics.
   * The chevron lives inside the player by construction, so there is no position test — only
   * the player existing and being playing, paused or buffering. Entering never calls play, so
   * a paused video stays paused at the same position and can be resumed from the card button.
   */
  function enterTouch() {
    if (state.active) { return { ok: false, reason: 'already-active' }; }
    var player = getMainPlayer();
    var video = getMainVideo(player);
    if (!player) { return { ok: false, reason: 'no-player' }; }
    if (!canEnterMiniplayer(player, video)) { return { ok: false, reason: 'not-playable' }; }
    state.active = true;
    state.videoId = currentVideoId();
    state.watchHref = currentSearch();
    // Snapshot the nodes the card owns, so a home feed preview player cannot hijack them.
    state.cardContainer = playerContainer();
    state.cardPlayer = player;
    state.cardVideo = video;
    state.containerReplacedLogged = false;
    state.playerReplacedLogged = false;
    lastHomeStateLog = 0;
    ensureStyle();
    removeChevron();
    document.documentElement.classList.add(HTML_CLASS);
    var minimized = setMinimized(player, true);
    setActiveMiniplayer(player, true);
    schedule(function () { ensureCardControls(player); }, 16);
    schedule(function () { ensureCardControls(getMainPlayer()); }, 120);
    bindPlayerControls(player);
    post({ type: 'miniplayer', state: 'active' });
    log('info', 'entered miniplayer' + (minimized ? '' : ' (setMinimized unavailable)') +
      ' video=' + String(state.videoId || '-'));
    return { ok: true, videoId: state.videoId };
  }

  /** Public entry point for non-gesture callers (diagnostics, tests). */
  function enter() {
    return enterTouch();
  }

  function exit(options) {
    var focus = !!(options && options.focus);
    var player = (state.cardPlayer && isInDocument(state.cardPlayer)) ? state.cardPlayer : getMainPlayer();
    var wasActive = state.active;
    state.active = false;
    state.expanding = false;
    cardTap = null;
    clearCardDrag();
    state.returnTo = null;
    clearCardPendingReload();
    state.enterTimer = null;
    if (state.kickTimer) { clearTimeout(state.kickTimer); state.kickTimer = null; }
    try { document.documentElement.classList.remove(HTML_CLASS); } catch (e) { /* ignore */ }
    removeCardControls();
    restoreCardStyles();
    try { document.body.style.overflow = ''; } catch (e) { /* ignore */ }
    if (player) {
      setMinimized(player, false);
      setActiveMiniplayer(player, false);
    }
    if (wasActive) {
      var action = (options && options.action) || 'close';
      if (!(options && options.silent)) { post({ type: 'miniplayer', state: 'closed', action: action }); }
      log('info', 'closed miniplayer (' + action + ') video=' + String(state.videoId || '-'));
      schedule(ensureChevron, 60);
    }
    state.cardContainer = null;
    state.cardPlayer = null;
    state.cardVideo = null;
    return true;
  }

  /**
   * Expand: if the page has since moved to another (non-watch) page, go back to the video
   * that is playing in the card. On a browse page the card stays up (and playback keeps
   * going) while YouTube's SPA navigation to the watch page runs; once the watch page for the
   * playing video lands, the card class is dropped so the player simply expands in place —
   * one player, no re-buffer, no white flash. A fallback closes the card if navigation never
   * lands (e.g. the SPA refused the link).
   */
  // Stage 2: the watch web view is still on the watch page, so expanding is purely local CSS
  // exit + a native command to grow the web view frame back to full screen. No navigation.
  function expand(source) {
    if (!state.active) { return false; }
    exit({ focus: true, action: 'expand' });
    log('info', 'expanded miniplayer in place (' + String(source || '') + ', native expand)');
    schedule(ensureChevron, 60);
    return true;
  }

  function closeMiniplayer(source) {
    var player = getMainPlayer();
    exit({ action: 'close' });
    try {
      if (player && typeof player.stopVideo === 'function') { player.stopVideo(); }
    } catch (e) { /* ignore */ }
    log('info', 'stopped playback (' + String(source || '') + ')');
  }

  function isActive() {
    return !!state.active;
  }

  // ===========================================================================
  // YouTube's own miniplayer controls
  // ===========================================================================

  function bindPlayerControls(player) {
    if (!player || player.__onlyuMiniBound) { return; }
    player.__onlyuMiniBound = true;
    player.addEventListener('click', function (event) {
      if (!state.active) { return; }
      var target = event.target;
      while (target && target !== player) {
        var cls = String(target.className || '');
        if (cls.indexOf('ytp-miniplayer-close-button') >= 0 || cls.indexOf('ytp-gated-actions-overlay-miniplayer-close-button') >= 0) {
          event.stopPropagation();
          closeMiniplayer('close-control');
          return;
        }
        if (cls.indexOf('ytp-miniplayer-expand-watch-page-button') >= 0) {
          event.stopPropagation();
          expand('expand-control');
          return;
        }
        target = target.parentElement;
      }
    }, true);
  }

  function bindPlayerApiHooks(player) {
    if (!player || player.__onlyuMiniHooked || typeof player.setMinimized !== 'function') { return; }
    player.__onlyuMiniHooked = true;
    var original = player.setMinimized;
    try {
      player.setMinimized = function (value) {
        var result = original.apply(this, arguments);
        // If YouTube or its own controls leave the minimized state while our card is up
        // (for example the "onCloseMiniplayer" path), close the card with it.
        if (state.active && !value) {
          schedule(function () {
            if (state.active && !isMinimized(getMainPlayer())) {
              state.active = false;
              document.documentElement.classList.remove(HTML_CLASS);
              removeCardControls();
              post({ type: 'miniplayer', state: 'closed' });
              log('info', 'player left minimized state; closing card');
            }
          }, 80);
        }
        return result;
      };
    } catch (e) { /* player methods may be non-writable; the click controls still work */ }
  }

  function isMinimized(player) {
    if (!player) { return false; }
    try {
      if (typeof player.isMinimized === 'function') { return !!player.isMinimized(); }
    } catch (e) { /* fall through */ }
    try {
      var root = player.getRootNode ? player.getRootNode() : player;
      return !!(root && root.classList && root.classList.contains('ytp-player-minimized'));
    } catch (e) {
      return String(player.className || '').indexOf('ytp-player-minimized') >= 0;
    }
  }

  // ===========================================================================
  // Keeping the card alive: SPA navigation, re-renders, layout re-application
  // ===========================================================================

  var lastWatchHref = null;

  function checkNavigation() {
    var href = currentSearch();
    if (href === lastWatchHref) { return; }
    var previous = lastWatchHref;
    lastWatchHref = href;
    var nowWatch = onWatchPage();
    var wasWatch = !!previous && isWatchHref(previous);
    log('debug', 'nav ' + String(previous || '-') + ' → ' + href +
      (nowWatch ? ' (watch depth ' + (wasWatch ? watchDepth + 1 : 1) + ')' : ' (browse)') +
      ' active=' + (state.active ? '1' : '0') + ' expanding=' + (state.expanding ? '1' : '0'));

    if (!nowWatch) {
      watchDepth = 0;
      if (state.active) {
        var target = state.returnTo;
        if (target && href === target.href && state.expanding === false) {
          // Landed back on the browse page we came from: restore where the user was.
          clearCardPendingReload();
          browseMemo = { href: href, scrollY: target.scrollY || 0 };
          scheduleScrollRestore(target.scrollY || 0, href);
          state.returnTo = null;
          lastHomeStateLog = 0;
          log('info', 'returned to browse ' + href + ' (restoring scroll ' + (target.scrollY || 0) + ')');
        } else {
          // The user navigated elsewhere with the card up: follow along.
          browseMemo = { href: href, scrollY: window.scrollY || 0 };
        }
        // Moving between non-watch pages: re-apply the fixed card after YouTube re-renders.
        schedule(applyCard, 60);
        schedule(applyCard, 400);
      } else {
        // Normal browsing on a non-watch page: remember it for the next minimize.
        browseMemo = { href: href, scrollY: window.scrollY || 0 };
        schedule(ensureChevron, 60);
      }
      return;
    }

    // Now on a watch page, possibly a different video.
    watchDepth = wasWatch ? watchDepth + 1 : 1;
    if (!state.active) {
      schedule(ensureChevron, 60);
      return;
    }
    // Stage 2: the card lives in the resized watch web view. Route changes inside that web
    // view (auto-advance, next, related video) keep the card alive and just follow the video.
    state.watchHref = href;
    var vid = currentVideoId();
    if (vid && vid !== state.videoId) {
      log('info', 'card video changed ' + String(state.videoId || '-') + ' → ' + vid);
      state.videoId = vid;
    }
    schedule(applyCard, 60);
  }

  function applyCard() {
    if (!state.active) { return; }
    var currentContainer = playerContainer();
    var container = currentContainer;
    if (state.cardContainer && state.cardContainer !== currentContainer) {
      if (isInDocument(state.cardContainer)) {
        container = state.cardContainer;
        if (!state.containerReplacedLogged) {
          state.containerReplacedLogged = true;
          log('warn', 'card container node replaced in DOM; keeping the tracked container');
        }
      } else {
        state.cardContainer = currentContainer;
        if (!state.containerReplacedLogged) {
          state.containerReplacedLogged = true;
          log('warn', 'card container node replaced and tracked node gone; adopting current container');
        }
      }
    } else if (!state.cardContainer && currentContainer) {
      state.cardContainer = currentContainer;
    }

    var currentPlayer = getMainPlayer();
    var player = currentPlayer;
    if (state.cardPlayer && state.cardPlayer !== currentPlayer) {
      if (isInDocument(state.cardPlayer)) {
        player = state.cardPlayer;
        if (!state.playerReplacedLogged) {
          state.playerReplacedLogged = true;
          log('warn', 'card player node replaced in DOM; keeping the tracked player (current=' +
            describeEl(currentPlayer) + ' video=' + String(playerVideoId(currentPlayer) || '-') + ')');
        }
      } else {
        state.cardPlayer = currentPlayer;
        if (!state.playerReplacedLogged) {
          state.playerReplacedLogged = true;
          log('warn', 'card player node replaced and tracked player gone; adopting current player');
        }
      }
    } else if (!state.cardPlayer && currentPlayer) {
      state.cardPlayer = currentPlayer;
    }

    if (!container || !player) {
      // YouTube tore the player down (mobile web sometimes unmounts it); close cleanly.
      if (!container) {
        exit({ action: 'lost' });
        return;
      }
      return;
    }
    ensureStyle();
    if (!document.documentElement.classList.contains(HTML_CLASS)) {
      document.documentElement.classList.add(HTML_CLASS);
    }
    if (!isMinimized(player)) {
      setMinimized(player, true);
      setActiveMiniplayer(player, true);
    }
    var video = state.cardVideo;
    if (!video || !isInDocument(video)) {
      video = getMainVideo(player);
      state.cardVideo = video;
    }
    // Force the card visible on browse pages (YouTube hides the sticky player container there).
    forceCardVisible(container, player, video);
    // Follow the video playing in the card (auto-advance, next) so tapping expands the right one.
    if (!state.expanding) {
      var nowId = playerVideoId(player) || currentVideoId();
      if (nowId && nowId !== state.videoId) {
        log('info', 'card video changed ' + String(state.videoId || '-') + ' → ' + nowId +
          ' src=' + videoSrc(video));
        state.videoId = nowId;
      }
    }
    bindPlayerControls(player);
    bindPlayerApiHooks(player);
    ensureCardControls(player);
    updateCardControls();
    if (!onWatchPage()) {
      var now = Date.now();
      if (now - lastHomeStateLog >= 2000) {
        lastHomeStateLog = now;
        logHomeCardState(container, player, video);
      }
    }
  }

  var lastChevronPass = 0;

  // YouTube mutates the page far faster than the card needs restyling: apply at once, then at
  // most every 100 ms, with a trailing run so the final state is always applied.
  var CARD_APPLY_MS = 100;
  var lastCardApplyAt = 0;
  var cardApplyPending = false;

  function applyCardThrottled() {
    if (cardApplyPending) { return; }
    var wait = CARD_APPLY_MS - (Date.now() - lastCardApplyAt);
    if (wait <= 0) {
      lastCardApplyAt = Date.now();
      applyCard();
      return;
    }
    cardApplyPending = true;
    schedule(function () {
      cardApplyPending = false;
      lastCardApplyAt = Date.now();
      applyCard();
    }, wait);
  }

  function installObservers() {
    var onNavigateFinish = function () { checkNavigation(); ensureChevron(); };
    var onNavigateStart = function () {
      // During expand() wait for the watch page to finish rendering so the card does not
      // unpin mid-transition.
      if (state.active && !state.expanding) { schedule(checkNavigation, 0); }
      schedule(ensureChevron, 200);
    };
    // YouTube's mobile client fires navigation events on document and/or window depending on
    // the build; listen on both so route tracking does not depend on the 700 ms sweep alone.
    var navTargets = [document, window];
    for (var nt = 0; nt < navTargets.length; nt++) {
      try {
        navTargets[nt].addEventListener('yt-navigate-finish', onNavigateFinish, true);
        navTargets[nt].addEventListener('yt-navigate-start', onNavigateStart, true);
      } catch (e) { /* ignore */ }
    }
    try {
      window.addEventListener('popstate', function () {
        schedule(checkNavigation, 0);
        schedule(ensureChevron, 200);
      }, true);
    } catch (e) { /* ignore */ }
    try {
      window.addEventListener('touchstart', clearScrollRestore, { passive: true, capture: true });
      window.addEventListener('wheel', clearScrollRestore, { passive: true, capture: true });
    } catch (e) { /* ignore */ }
    try {
      var observer = new MutationObserver(function () {
        if (state.active) {
          if (!document.getElementById(PLAYER_CONTAINER_ID)) {
            exit({ action: 'lost' });
            return;
          }
          applyCardThrottled();
          return;
        }
        // Watch pages: put the chevron back after YouTube re-renders the player (new video,
        // controls redrawn, SPA navigation). Debounced so scrolling playback is not disturbed.
        var now = Date.now();
        if (now - lastChevronPass < 600) { return; }
        lastChevronPass = now;
        schedule(ensureChevron, 250);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }
    // A slow sweep catches layout writes (inline styles, class changes) the observer misses.
    try {
      every(function () {
        // Route tracking runs on every tick, active or not, so lastWatchHref / watchDepth /
        // browseMemo are up to date before the user minimizes.
        checkNavigation();
        if (!state.active) {
          ensureChevron();
          return;
        }
        applyCard();
        updateCardControls();
      }, 700);
    } catch (e) { /* ignore */ }
  }

  // ===========================================================================
  // Public API
  // ===========================================================================

  window.__onlyuMini = {
    version: VERSION,
    enter: enter,
    exit: exit,
    expand: expand,
    isActive: isActive,
    setDragging: setDragging,
    placeChevron: ensureChevron,
    // Diagnostics helpers.
    state: function () {
      return {
        active: !!state.active,
        videoId: state.videoId,
        watchHref: state.watchHref,
        returnTo: state.returnTo,
        expanding: !!state.expanding,
        watchDepth: watchDepth,
        browse: browseMemo,
        restoredScroll: restoreScroll ? restoreScroll.y : null,
        minimized: isMinimized(getMainPlayer()),
        scrollY: window.scrollY || 0
      };
    }
  };

  try {
    lastWatchHref = currentSearch();
    if (!onWatchPage()) { browseMemo = { href: lastWatchHref, scrollY: window.scrollY || 0 }; }
    checkCardPendingReload();
    ensureStyle();
    installCardTap();
    installObservers();
    bindPlayerApiHooks(getMainPlayer());
    bindPlayerControls(getMainPlayer());
    ensureChevron();
  } catch (e) {
    log('warn', 'miniplayer setup failed: ' + e);
  }

  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
})();
