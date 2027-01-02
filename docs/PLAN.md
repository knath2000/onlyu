# Onlyu — Implementation Plan

Status: **Phases 0–2 done on device** (Phase 1 v0.2.0; Phase 2 v0.3.1 ad blocking, header fix, confirmed working by the user). **Phase 3 implemented (v0.4.0; v0.4.1–v0.4.3 fixes after device tests)** — header "Open App" pill hidden (v0.4.1, confirmed fixed). Background auto-resume: v0.4.2 logs showed the lock sequence on device — the system pause event fires ~41 ms BEFORE `willResignActive` reaches JS, and a stale cycle opened earlier by a swallowed `blur` had already expired, so `leaveForeground()` opened a fresh cycle and snapshotted "not playing" (the 150 ms tolerance only ran in the other branch). v0.4.3 (`background.js` v0.4.1): `leaveForeground()` always opens a fresh cycle at `willResignActive`, with a 1 s pre-pause tolerance (a pause up to 1 s before leaving counts as the system transition pause). Harnesses green, v0.4.3 (8) fixed auto-resume (user-confirmed); v0.4.4 (9) fixes pause-on-return auto-resuming. Verification pending. Next: verify Phase 3 on device, then Phase 4. **v0.7.0 (build 21): high-resolution playback stutter fix** — native hardware-decode requirement for VP9/AV1 plus `codec-guard.js` fallback, and injected-script hot-path throttling; harnesses green, installed on the iPhone, device verification pending. **v0.8.0 (build 22): >1080p restored and confirmed smooth on device** — the v0.7.0 VP9 requirement was reverted (WebKit hardware-decodes VP9 on iOS since iOS 26.2's public supplemental-decoder opt-in), `codec-guard.js` v0.2.0 only keeps software 10-bit VP9 out, and AV1 stays hardware-only. See "Playback smoothness & scripting overhead" below and ARCHITECTURE §3.
Last updated: 2026-12-31 (build 96: Onlyu's controls over the page's picture, stage 3 of 4, first half; phone checks open, TESTING.md §67); before that: 2026-12-31 (build 95: the page's data stands in for a refused or late stream, now also as H.264, stage 2 of 4 towards no web player; TESTING.md §64 and §66 rows open); before that: 2026-12-29 (build 90: quality limits that save power; installed on the phone, TESTING.md §63 rows open); before that: 2026-12-29 (build 89: less work nobody sees; the user reports it all works, TESTING.md §62); before that: 2026-12-28 (build 88: no audio tap in PiP at speeds other than 1x, TESTING.md §61 rows open); before that: 2026-12-27 (build 87: the sound follows the speed again, TESTING.md §60); before that: 2026-12-27 (build 86: less buffering, stage 1; installed on the phone, TESTING.md §59 rows open); before that: 2026-12-27 (build 85: the native player's menus look like the YouTube app's; installed on the phone, TESTING.md §58 rows open); before that: 2026-12-26 (build 84: the hidden watch page prewarm finishes, so the first video opens without a full load; TESTING.md §57 phone rows open); before that: 2026-12-26 (build 83: 1440p and 2160p in the native quality menu; reported as looking good on the phone, TESTING.md §55 rows open); before that: 2026-12-25 (build 74: native first, then web with a notice; reported as working great on the phone, TESTING.md §48 rows open); before that: 2026-12-25 (build 72: no inline thumbnail previews; reported as looking great on the phone, TESTING.md §46 rows open); before that: 2026-12-25 (build 71: the web player only by choice when native fails; reported as working great on the phone, TESTING.md §45 rows open); before that: 2026-12-25 (build 70: the pull-down on the title opens the native player's full screen, confirmed on the phone, TESTING.md §44); before that: 2026-12-25 (build 69: stage 4, auto-generated captions in the native player; phone checks pending, TESTING.md §43); before that: 2026-12-25 (build 68: stage 3, native player for every video, native miniplayer, next video in the same player; reported as working great on the phone, TESTING.md §42 rows open); before that: 2026-12-25 (build 67: stage 2, full screen title, action row and landscape zoom; reported as looking good on the phone, TESTING.md §41 rows open); before that: 2026-12-25 (build 66: stage 1 of the YouTube-style native player, own controls; still started by the button; reported as looking great on the phone, TESTING.md §40 rows open); before that: 2026-12-25 (build 65: optional native player, working on the phone including lock screen play; other TESTING.md §39 checks open); before that: 2026-12-25 (builds 63–64: HLS native playback test, played once on the phone, checks pending; see "HLS re-check"); before that: 2026-12-24 (playback and queue reliability, Stages 1–2B done and confirmed, Stages 3–4 planned; see [that section](#playback-and-queue-reliability-stages-14)); earlier: 2026-12-22 (Step 4 first-open watch prewarm — automatic hidden home-shell prewarm on Wi-Fi and cellular after browse settles, `NWPathMonitor` policy with Low Data Mode skip and `ONLYU_WATCH_PREWARM=0/1` overrides, JS `watchShell state:"router"` readiness, prewarm state machine + separate prewarm/target `WKNavigation` race guards, diagnostics snapshot/logs + `perf router-ready` — implemented, build + harnesses green, **device-tested by the user**: "Seems to work better" (remaining cellular/Low Data Mode/edge-case matrix in `TESTING.md` §8.16); fast watch opening + synchronized reveal — retained watch web view, SPA navigation via `watch-lifecycle.js`, native thumbnail loading cover, readiness-gated reveal, event-driven autoplay, memory-warning release — implemented, build + harnesses green, **confirmed on device by the user**: "So far everything so good"; 2026-12-21: `miniplayer.js` v0.7.3–v0.7.5 watch player + watch-next chips row now scroll away with the page in the full-screen watch view, **confirmed on device**; Phase 0 native video spike recorded no-go and left dormant; 2026-12-20: v0.9.9 Stage 2 dual-webview miniplayer confirmed on device; `fullscreen.js` v0.2.7 playback-controls auto-hide accepted by the user; `miniplayer.js` v0.7.0 YouTube-app-style card — video + two big translucent pause/close circles only, all watch chrome hidden, 18pt opaque rounded card — and v0.7.1 play/pause glyph fix (tracked card video/player, state-derived glyph, document-capture media listeners) both **confirmed working on device** by the user; `miniplayer.js` v0.7.2 chevron on paused videos + in-card Play resume **confirmed working on device** by the user; ended/cued refusal covered by harness §3).

## 1. Goal

A personal iPhone app that plays YouTube with:

- **No ads** — no preroll, midroll, feed, search or Shorts ads, and no anti-adblock modals
- **Background playback** — audio continues when the screen is locked or another app is in front
- **Picture-in-Picture** — a floating video window that keeps playing
- **A queue** — add videos, reorder, auto-advance, persisted across launches
- **Google sign-in** — subscriptions, history, playlists, likes, personalised home all work
- **A native feel** — YouTube's own mobile UI for everything, with as little of our own UI as possible

### Non-goals for v1

Public distribution, App Store submission, iPad/Apple TV/Mac, video downloads, Chromecast (needs a direct media URL), a custom feed or recommendation UI, SponsorBlock, DeArrow, a custom player, offline playback.

## 2. Chosen approach

**Web-native wrapper.** A `WKWebView` loads `https://m.youtube.com/`. YouTube's own web client provides every screen (home, subscriptions, search, watch page, comments, playlists, Shorts, settings, login). Six small injected JavaScript modules and a thin native Swift shell add the capabilities the web does not have:

| Goal | Where it is implemented |
| --- | --- |
| No ads | `adblock.js` prunes `adPlacements`, `playerAds`, `adSlots`, `adBreakHeartbeatParams` and feed ad renderers from player/feed responses; `adblock-rules.json` blocks ad hosts; `ui-cleanup.js` hides leftovers |
| Smooth high-resolution playback | `WebViewConfigurationBuilder` AV1 hardware-decode policy + `codec-guard.js`; VP9 is left to WebKit, which hardware-decodes it up to 4K on iOS, and AV1 is hardware-only (A17 Pro+) |
| Background play | `AVAudioSession(.playback)` + `UIBackgroundModes: audio`; `background.js` fakes page visibility and re-plays within a 2 s window; Swift calls `window.__onlyuBg.resume()` on backgrounding |
| PiP + fullscreen | `fullscreen.js` restores the fullscreen button and routes it to `video.webkitEnterFullscreen()`; iOS's native fullscreen player provides PiP, AirPlay and lock-screen controls |
| Queue | `QueueStore` in Swift + `queue-bridge.js` events; auto-advance via `loadVideoByPlayerVars` |
| Sign-in | Normal Google login in the web view with `WKWebsiteDataStore.default()` and the default Safari-like user agent; popup handling in `WKUIDelegate` |
| Native feel | YouTube's own UI, forced dark theme, black launch background, swipe back/forward gestures, no app-specific UI except a queue sheet and diagnostics |

### Why not the alternatives

- **Hybrid / custom "Enhanced Player" (AVPlayer + extracted stream):** this is the part of Video Lite that kept breaking (`docs/RESEARCH.md` §1). SABR, PoToken and server-stitched ads make direct stream extraction a moving target. It would be a second full-time project and is not needed for any of the five goals.
- **Fully native client (InnerTube + AVPlayer):** gives robust background/PiP/queue but requires rebuilding feeds, search, comments, playlists and login (SmartTubeIOS/Yattee style). That directly violates "as little UI reinvention as possible".

Both alternatives remain possible as later add-ons (Phase 7), never as the primary engine.

## 3. Decisions

| ID | Decision | Rationale |
| --- | --- | --- |
| D1 | Web-native wrapper on `m.youtube.com` | Zero UI reinvention; streaming stays YouTube's problem |
| D2 | All injected JS ships in the app bundle; no remote code | Security, and App Review rules if it ever leaves the phone; remote *data* is acceptable later |
| D3 | Injected scripts run in the page world, all frames, fixed order `codec-guard → adblock → background → fullscreen → ui-cleanup → queue-bridge` | Hooks must patch the page's own objects; ordering guarantees pruning and codec hiding are installed before the page runs |
| D4 | PiP and fullscreen come from iOS's system player via `webkitEnterFullscreen()`, not an `AVPlayer` we own | No stream extraction; PiP and background-while-PiP come for free |
| D5 | Queue, settings and diagnostics are native Swift | Small state machines; not worth doing in the page |
| D6 | Personal distribution only: free Apple Personal Team `ZF7B8XHJ8P`, bundle ID `com.knath88.onlyu`, iPhone 14 Pro `00008120-000A75340AC0201E` | Free re-sign every 7 days is acceptable for a personal app; see `SETUP.md` |
| D7 | No `SFSafariViewController`, no custom user agent suffix, no `WKURLSchemeHandler` for https | Cannot inject scripts in SFSafariViewController; branding the UA breaks Google sign-in; WKWebView cannot intercept https |
| D8 | iOS 17.0 minimum, iPhone only | Uses modern WebKit APIs (`isElementFullscreenEnabled`, PiP content source) and matches the target device |
| D9 | Keep the generic "browser" posture; no YouTube branding, no "ad-free" promises in bundle name or metadata | Matches what working apps do; matters if distribution ever changes |
| D10 | Keep AV1 hardware-only via the private `WKWebViewConfiguration` `_mediaContentTypesRequiringHardwareSupport` / `_allowMediaContentTypesRequiringHardwareSupportAsFallback` keys, and leave VP9 to WebKit (which hardware-decodes it on iOS); `codec-guard.js` only refuses software 10-bit VP9 | AV1 has a hardware decoder only from A17 Pro on; requiring hardware decode guarantees YouTube never picks a software AV1 stream. VP9 must **not** be required or hidden: v0.7.0 did that and capped every video at 1080p, while WebKit reports 4K60 VP9 as `powerEfficient` on the iPhone 14 Pro (see ARCHITECTURE §3, measured 2026-12-20). Private API is acceptable for a personal, sideloaded app and guarded so a future iOS removal degrades to WebKit's own answers |

## 4. Phases

Each phase is shippable on its own: if a later phase misbehaves, earlier capabilities keep working. Check items off here as they land and bump the status table in `README.md`.

### Phase 0 — Workspace, docs, compiling skeleton ✅ (done 2026-12-19)

- [x] Root docs: `README.md`, `docs/PLAN.md`, `docs/ARCHITECTURE.md`, `docs/USERSCRIPTS.md`, `docs/RESEARCH.md`, `docs/SETUP.md`, `docs/TESTING.md`
- [x] `Onlyu.xcodeproj` (synchronized-folder project, shared scheme, automatic signing with team `ZF7B8XHJ8P`)
- [x] Swift skeleton: `OnlyuApp`, `ContentView`, `WebViewContainer`, `BrowserController`, `WebViewConfigurationBuilder`, `ScriptLoader`, `ContentRuleStore`, `PlaybackAudioSession`, `WeakScriptMessageHandler`
- [x] Bundle resources: placeholder script modules that announce themselves over the bridge, starter `adblock-rules.json`, asset catalog, partial `Config/Info.plist` with `UIBackgroundModes: audio`
- [x] Helper scripts: `scripts/build.sh` (unsigned compile check), `scripts/run-device.sh` (build → install → launch on the paired iPhone)
- [x] Unsigned generic-device build verified with `xcodebuild`

**Exit criteria:** project builds; docs describe every module; skeleton loads `m.youtube.com` on device (verified in Phase 1).

### Phase 1 — Browser shell & sign-in ✅ (v0.2.0, confirmed working on device 2026-12-19)

Implemented in code:

- [x] Navigation policy: `http`/`https`/`about`/`blob`/`data` allowed in-app; `youtube://`, `intent://`, `itms-apps://` cancelled and logged; cancelled loads are not reported as failures
- [x] `WKUIDelegate` popup handling: `target="_blank"` / `window.open` http(s) URLs load in the main web view; non-web schemes cancelled; `about:blank` popups ignored so the current page is not blanked
- [x] `Bridge/BridgeMessage.swift`: typed decoding for `scriptInstalled`, `log`, `navigation`, `player`, `stats`, and `unknown` (forward compatible); verified with a standalone decode test
- [x] `Features/DiagnosticsStore.swift` + `Support/Log.swift`: records installed script versions and install counts, content-rule state and rule count, page loads, current/last-navigation URLs, stats, recent logs; mirrors everything to `os_log` (`com.knath88.onlyu` categories)
- [x] Hidden diagnostics entry point: three-finger double tap on the web view → `BrowserModel.isDiagnosticsPresented` → `DiagnosticsView` sheet (app version, content rules, scripts, stats, navigation, recent logs, Copy diagnostics, Reload); does not block YouTube's own gestures
- [x] `ui-cleanup.js` v0.2.0 (first rules): hide "Open in YouTube app" smart banners/interstitials and app-promo shelves/mealbar promos; force dark theme (`<html dark>`, color-scheme) scoped to YouTube hosts only; re-applied on SPA navigation and attribute rewrites
- [x] Native polish: black background (no white flash), `overrideUserInterfaceStyle = .dark`, swipe-back gesture, portrait + landscape orientations, light status bar via dark appearance, no app-specific tab bar or chrome
- [x] Header below the status bar (v0.3.1): the web view respects the top safe area, so YouTube's search row, menus and back button are pushed down below the status bar / Dynamic Island like the native app; bottom and horizontal edges stay edge-to-edge so the web tab bar and landscape content are not boxed in (black background behind the status bar). Verified on device by screenshot.
- [x] Version bumped to 0.2.0 (2); layout fix in 0.3.1 (4)

Device status (2026-12-19): v0.2.0 (2) signed with the Personal Team, installed and launched on Kayla's iPhone. Screenshot after launch shows `m.youtube.com` home rendering in dark mode with no "Open in YouTube app" banner, and the app process stays running.

Device verification (confirmed by the user on 2026-12-19):

- [x] Install on the paired iPhone with `scripts/run-device.sh`; app launches and shows YouTube's mobile home
- [x] Confirm the app stays signed in across relaunch after signing in to Google
- [x] Verify Google sign-in end to end: account chooser popup, consent screens, 2FA if enabled; no bounce to Safari or the YouTube app
- [x] Open the diagnostics sheet with a three-finger double tap and confirm all six scripts show a version (green), content rules show "active (8 rules)", and page loads increment
- [x] Confirm the "Open in YouTube app" banner/interstitial is gone and the page is dark
- [x] Confirm external `https` links (channel links, merch, etc.) stay in the web view; confirm a `youtube://` link is cancelled and logged
- [x] Check rotation in the watch page and home, notch/Dynamic Island layout, swipe-back, no white flash on launch

**Exit criteria:** `TESTING.md` §1 passes (sign-in, relaunch persistence, subscriptions, history, likes, playlists, no app bounces).

### Phase 2 — Ad blocking ✅ (v0.3.0/v0.3.1, confirmed working by the user 2026-12-19)

Implemented in code and verified with a Node harness (`scripts/test-scripts.sh`):

- [x] `adblock.js` v0.2.0: hooks at document start in all frames, active on YouTube hosts only — `fetch` (endpoint-filtered; returns a new `Response` with pruned JSON, keeping status/headers minus `content-length`/`content-encoding` and the original `url`), XHR (legacy fallback; shadows `responseText`/`response` on the instance), `JSON.parse` (marker-regex pre-check so non-ad JSON is untouched), and `ytInitialPlayerResponse` / `ytInitialData` accessor setters; idempotent guard, fail-soft per hook, silent no-op on non-YouTube frames
- [x] Prunes `adPlacements`, `playerAds`, `adSlots`, `adBreakHeartbeatParams`, `auxiliaryUi.messageRenderers.upsellDialogRenderer` from player responses and the feed/search/next renderer keys (documented list plus candidates `promotedSparklesTextSearchRenderer`, `carouselAdRenderer`, `brandVideoShelfRenderer`); iterative walk capped at 200k nodes; `serverStitchedAd` detected for diagnostics only (not stripped)
- [x] Enforcement handling: `ytd-enforcement-message-view-model` (and its enclosing `tp-yt-paper-dialog`) removed, playback resumed if it was playing in the last 60 s; text-matched "Experiencing interruptions?" / "ad blockers violate ToS" prompts dismissed inside `tp-yt-paper-dialog` / promo containers only (text scan throttled to 1 s); "still watching?" confirm dialogs auto-clicked (affirmative button preferred, last-button fallback, dialog removal fallback)
- [x] Stats: `{ pruned, blocked, dismissed, ssai }` over the bridge with leading+trailing throttle (≤1 message per 1.2 s). `pruned` = responses with ≥1 ad key removed; `blocked` = total keys removed; `dismissed` = dialogs/prompts handled; `ssai` = server-stitched ad marker seen
- [x] `adblock-rules.json` starter rules kept as-is (ad hosts + ad-only YouTube paths; no `googlevideo.com`, no broad `youtubei`); still to be validated on device
- [x] `ui-cleanup.js` v0.3.0: backup hide rules for leftover ad containers (`ytd-ad-slot-renderer`, `ytd-companion-slot-renderer`, `ytd-promoted-sparkles-web-renderer`, `ytd-display-ad-renderer`, `ytd-promoted-video-renderer`, `ytd-in-feed-ad-layout-renderer`, and `ytm-*` counterparts)
- [x] Node harness `scripts/tests/adblock.test.mjs` run by `scripts/test-scripts.sh`: JSON.parse player/feed pruning, untouched plain JSON, initial-property setters, fetch hook metadata + non-endpoint pass-through, stats throttle, idempotence — all passing
- [x] Installed and launched on Kayla's iPhone (v0.3.0, build 3): signed-in home feed renders in dark mode with the hooks active; no visible in-feed ads at the top of the feed

Device verification (confirmed by the user on 2026-12-19):

- [x] `TESTING.md` §2: no preroll, midroll, feed, search, Shorts or live ads across the test set; seeking, quality, captions and speed unchanged
- [x] Diagnostics shows `adblock v0.2.0` and `ui-cleanup v0.3.0`, stats counters rising when watch pages load
- [x] Enforcement modal and "Experiencing interruptions?" prompts handled without complaints
- [x] Feed and watch-page layout intact
- [x] Content rules do not interfere with playback (starter rules kept)

**Exit criteria:** `TESTING.md` §2 passes: no preroll/midroll/feed/search/Shorts ads across the test set; no enforcement modal; seeking, quality and captions unaffected; home feed still populates.

### Phase 3 — Background play 🟡 (implemented in v0.4.0, fixed in v0.4.1; re-verification pending)

Implemented in code and verified with a Node harness (`scripts/test-scripts.sh`):

- [x] `background.js` v0.3.0 (top YouTube frame only; silent passive marker in sub-frames and non-YouTube hosts):
  - visibility spoof on `Document.prototype`: `hidden`, `webkitHidden`, `visibilityState`, `webkitVisibilityState` → false/"visible", `hasFocus()` → true (only when configurable)
  - capture-phase swallowing of `visibilitychange`, `webkitvisibilitychange`, `pagehide`, `freeze`, `blur` on both window and document; a swallowed event only opens the background cycle if none is active — it never overwrites the `leaveForeground()` snapshot after the system pause
  - **v0.4.1 fix:** `leaveForeground()` is called from Swift on `willResignActiveNotification` while the video is still on screen; it snapshots `wasPlaying` (tolerating a system pause in the last 150 ms) and opens the cycle. First device test had shown audio pausing on lock/app-switch even though lock-screen/Dynamic Island play worked
  - pause safety net: capture-phase `pause` listener for the main video resumes within 2 s of leaving the foreground (play now + once after 250 ms); pauses later than 2 s (e.g. lock screen) are left alone
  - API on `window.__onlyuBg`: `leaveForeground()`, `enterForeground()`, `resume()` (only when paused, `wasPlaying`, and `hiddenAt` is within 6 s, and no late user pause was recorded), `isPlaying()`, `resumeAfterInterruption()`
- [x] Native `App/BackgroundPlaybackKeeper.swift` (owned by `BrowserController`): observes `willResignActiveNotification`, `didBecomeActiveNotification`, `didEnterBackgroundNotification`, `willEnterForegroundNotification`, `AVAudioSession.interruptionNotification`; on `willResignActive` calls `leaveForeground()`; on background activates the `.playback` audio session, begins a background task named `Onlyu.KeepPlaying` with expiration handler, and calls `resume()` after cumulative delays 0.15 / 0.5 / 1.0 / 1.8 / 3.0 / 4.5 s from a cancellable `Task`; ends the task when done, expired, or on foreground; logs notable events to diagnostics
- [x] Interruption handling: on `.began` records whether the video was playing (`isPlaying()`); on `.ended` with `.shouldResume` re-activates the audio session and calls `resumeAfterInterruption()` only if it was playing
- [x] Node harness `scripts/tests/background.test.mjs`: visibility spoof, swallowed events, pause net, silent-pause self-heal, later swallowed event, transition pause before `leaveForeground`, paused-before-leave respected, user pause after the 8 s window respected, `resumeAfterInterruption()`, sub-frame passivity — all passing
- [x] `ui-cleanup.js` v0.4.0: hide the header "Open App" pill button (no stable tag/class — matched by visible text/aria-label within the top 160 px and max 260×90 px, marked `data-onlyu-hidden="1"`; small button wrappers hidden too; swept on DOM mutations); harness `scripts/tests/ui-cleanup.test.mjs`
- [x] `ui-cleanup.js` v0.5.0 (app v0.4.5): thumbnail / feed preview autoplay guard — a `video` may only play inside the main player (`#movie_player`, `.html5-video-player`) or the Shorts player (`#shorts-player`, `ytm-shorts-player`, `ytd-reel-video-renderer`). `HTMLMediaElement.prototype.play` refuses every other `<video>` synchronously, a capture-phase `play` listener pauses any preview that starts through another path, and the 400 ms sweep pauses them, clears `autoplay`, sets `loop=false`, `muted=true` and resets them to the first frame (`data-onlyu-preview="1"`). Harness covers main player / Shorts allowed, preview refused, event-path pause
- [x] `ui-cleanup.js` v0.6.0 (app v0.4.6): v0.5.0 only blocked `<video>`, but home-feed scroll previews also use animated WebP/AVIF thumbnails (`i.ytimg.com/an_webp/<id>/…`, `an_avif`, `video-preview`) and preview videos wrapped in a generic `.html5-video-player`; `.html5-video-player` was in the allowed main-player selector and the animated images were not handled. Now: main player requires being inside `#movie_player` / the Shorts players and NOT inside a preview container (`ytd-video-preview`, `#video-preview-container`, `ytm-video-with-context-renderer`, `ytm-media-item`, `yt-thumbnail-view-model`, feed item renderers, …); animated-thumbnail `img`/`source`/`video` elements are swapped to the static `i.ytimg.com/vi/<id>/hqdefault.jpg` (or stopped for `<video>`); the sweep also checks `currentSrc`, and the MutationObserver watches `src`/`srcset`; blocked previews and frozen thumbnails are logged to diagnostics
- [x] `ui-cleanup.js` v0.6.1 (app v0.4.7): v0.6.0's preview-container blacklist also matched the watch-page main player (device log 15:21:21: `blocked preview video: video.video-stream < div.html5-video-container < div#movie_player`, which paused/muted the real video and made Now Playing pause behave oddly). `isMainPlayerVideo` is now a pure whitelist: `#movie_player` or a Shorts player container; no exclusion list
- [x] **v0.4.2 fix** (`background.js` v0.4.0, keeper, `PlaybackAudioSession`): v0.4.1 diagnostics showed `left foreground while playing` but no successful resume. Now: 8 s transition window; pause event net + page-side `setInterval` self-heal (250 ms) + native `resume()` immediately and every 250 ms for 8 s, all independent; `PlaybackAudioSession.configure()` activates `.playback`/`.moviePlayback` at launch; every resume attempt logs its state (`resume#N: play-called|skip:... video= paused= cycle= wasPlaying= elapsed= pauseDelta=`) and `play()` promise resolution/rejection to diagnostics
- [x] **v0.4.3 fix** (`background.js` v0.4.1): `leaveForeground()` unconditionally resets `hiddenAt`, re-snapshots `wasPlaying`, tolerates a `pause` in the preceding 1000 ms (observed 41 ms before `willResignActive`), restarts attempt numbering and the self-heal interval. Harness covers the exact lock sequence (stale expired cycle + pause 41 ms before `leaveForeground`), and a user pause 1.1 s before leaving is respected
- [x] **v0.4.7 fix** (`background.js` v0.4.3, keeper): 8 s transition window was too wide — Dynamic-Island pauses 4.4 s and 7.8 s after backgrounding were undone as "transition pauses" (device log 15:21:29 / 15:21:32), needing three presses. The real transition pause lands within ~60 ms of `willResignActive`, so the window is now 1 s before/after; a pause later than 1 s is logged as `pause after transition window -> treated as user pause`, stops the self-heal timer and is respected. Native retries: immediate + every 150 ms, 8 attempts
- [x] **v0.4.8 fix** (`background.js` v0.4.4): tapping the Dynamic Island / Now Playing card to return while audio plays in the background made iOS pause the media just before `didBecomeActive` (device log 15:27:33: pause at elapsed 3156 ms, then `enterForeground`), so the app opened paused. `enterForeground()` now undoes a pause that lands within 500 ms before the return when the video was playing in the background (`enterForeground: pause N ms before return -> resuming`); a user pause made earlier stays paused
- [x] **v0.4.9 fix** (`background.js` v0.4.5): on a slow swipe-up to the home screen iOS pauses the media when the gesture is recognised and `willResignActive` reached the page 1393 ms later (device log 15:29:33), beyond the 1 s pre-pause tolerance, so the session recorded "not playing" and stayed paused. `leaveForeground()` now accepts a pre-pause up to 3.5 s before resign when it was NOT caused by an in-page tap/click/key (in-page interaction in the 1.2 s before the pause marks it user-initiated; the home-indicator swipe is a system gesture and never fires in-page events). An in-app pause followed by a quick swipe home therefore stays paused; the `system pause N ms before resign` log line shows the slow-swipe case
- [x] **v0.4.9 fix** (`background.js` v0.4.9, app v0.9.9 build 33 — confirmed working by user on device 2026-12-20): lock after miniplayer expand produced ghost-playing — native handoff not prepared (`AVPlayerItem` `.unknown`), single system pause at 1445 ms undone by pause-net (`play() resolved; paused=false`), then WebKit's clock froze (t=11.48 at leave → 13.75 at return 12 s later) while `video.paused` stayed false and no further pause event came; `resume()` and self-heal skipped every retry as `skip:not-paused`, and the lock-screen scrubber extrapolated progress from the "playing" state. The self-heal interval is now a stall watchdog: checks `currentTime` progression while `paused=false`, kicks a frozen element with `pause()` + `play()` on the next task (own pause event ignored for 400 ms) every ~900 ms up to 8 s regardless of the 3 s user-pause window (user pauses set `paused=true` and stay respected), and at 8 s pauses the element so Now Playing matches reality. Logs: `stalled: video reports playing … pause+play kick`, `stall-kick pause ignored`, `stall-kick: play() resolved`, `stalled playback gave up after …`; `stateText()` gained `t=` and `ready=`. Harness covers kick, recovery without repeated kicks, and give-up
- [x] **v0.4.10 fix** (`BackgroundPlaybackKeeper.swift`): on a fast swipe the log showed `resume#1: play() resolved; paused=false` and `resumed playback after backgrounding`, yet audio was silent and the app-return pause arrived 4.1 s later (device log 15:35:54–15:35:58). Cause: since v0.4.7 the background task was ended when the 1 s resume loop finished (~1.2 s after backgrounding), so iOS suspended the app before WebKit's background audio was established — JS never observed a pause (`paused=false`) because the process was frozen. The 1 s resume window is now decoupled from the background task: the task is held until the app returns to the foreground (or a 28 s safety limit / system expiration), giving background audio time to take over; after that the `audio` background mode keeps the app alive. The audio session is also re-activated immediately before the first resume call. Dynamic Island pause/return behaviour is unchanged
- [x] **v0.4.4 fix** (`background.js` v0.4.2): after returning to the app, a swallowed foreground `blur`/`visibilitychange` opened a new cycle, so pressing pause re-triggered the transition pause net and auto-resumed for 8 s (device log 15:08:25–15:08:35). Swallowed lifecycle events now only call `stopImmediatePropagation()`; only `leaveForeground()` (native `willResignActive`) opens a cycle and only `enterForeground()` (native `didBecomeActive`) closes it. Harness covers a foreground pause after swallowed events
- [x] Installed and launched on Kayla's iPhone (v0.4.0, build 5; v0.4.1, build 6; v0.4.2, build 7; v0.4.3, build 8; v0.4.4, build 9; v0.4.5, build 10; v0.4.6, build 11; v0.4.7, build 12; v0.4.8, build 13; v0.4.9, build 14; v0.4.10, build 15; v0.5.0, build 16; v0.5.1, build 17; v0.5.2, build 18; v0.5.3, build 19)

Device verification still required:

- [ ] `TESTING.md` §3.1–3.8: 10+ minutes of locked-screen playback, app switching, Control Center / lock-screen play & pause, manual pause respected, Siri/call interruption resume, foreground return state, cellular, headphone route change
- [x] Lock and app-switch keep audio playing without tapping play (v0.4.3, confirmed by user)
- [x] v0.4.9: lock-screen playback after miniplayer expand no longer stalls silently with `paused=false`; stall watchdog recovers ghost playing and the lock-screen scrubber reflects real playback (build 33, confirmed by user)
- [x] Dynamic Island pause works on the first press; fast swipe-up keeps audio playing (v0.4.7, confirmed by user)
- [x] Home feed / search / watch-next thumbnails stay static (no inline preview video or animated thumbnail) and the watch-page player + Shorts still play (v0.4.6/v0.4.7, confirmed by user)
- [ ] v0.4.10: swiping up to the home screen with a video playing (fast or slow swipe) keeps audio playing in the background for at least 30+ s (log: `leaveForeground: playing=true ...` then `resumed playback after backgrounding`; the background task now stays alive ~28 s instead of ~1.2 s)
- [ ] v0.4.10: tapping the Dynamic Island / Now Playing card opens the app playing if background playback was ongoing and paused if it was paused; an in-app pause followed by a quick swipe home stays paused
- [ ] Diagnostics shows `codec-guard v0.1.0`, `background v0.4.5`, `fullscreen v0.2.5`, `ui-cleanup v0.6.2` and `queue-bridge v0.2.1`; resume attempts (`resume#N: play-called|skip:…`) and `play()` promise outcomes are logged
- [ ] Now Playing metadata and controls on the lock screen come from the page's Media Session (confirm; only add `MPNowPlayingInfoCenter`/`MPRemoteCommandCenter` if missing)
- [ ] "Still watching?" prompt does not stop background audio (handled by `adblock.js`); confirm `dismissed` rises if it appears

**Exit criteria:** `TESTING.md` §3 passes: 10+ minutes of locked-screen playback, app switching, Control Center, headphone pause/resume.

### Phase 4 — Fullscreen & Picture-in-Picture

- [x] `fullscreen.js` v0.2.0 (app v0.5.0): expose `fullscreenEnabled` / `webkitFullscreenEnabled` / `fullscreenElement` / `webkitFullscreenElement`, patch `requestFullscreen`/`webkitRequestFullscreen`/`webkitRequestFullScreen` → target or main `video.webkitEnterFullscreen()`, patch `exitFullscreen`/`webkitExitFullscreen`/`webkitCancelFullScreen`; no-op where the real API exists; tracks `webkitbeginfullscreen`/`webkitendfullscreen`
- [x] `fullscreen.js` v0.2.0: strips `disablePictureInPicture` property/attribute and `controlsList` token `nopictureinpicture` from every video (sweep + MutationObserver + `play`/`loadedmetadata`); adds `window.__onlyuFs.enterFullscreen()`, `enterPiP()`, `exitPiP()`, `isInPiP()`, `isPiPWanted()`
- [x] `fullscreen.js` v0.2.0: injects a PiP button (`button.ytp-button.onlyu-pip-button`, SVG PiP glyph, `aria-label="Picture in picture"`) immediately **left of the CC button** (`.ytp-subtitles-button`) in the standard watch-page control bar; re-inserted on player re-render/SPA navigation; tapping it calls `webkitSetPresentationMode("picture-in-picture")` (fallback `requestPictureInPicture()`) synchronously from the click gesture
- [x] PiP guard (`fullscreen.js` v0.2.0): YouTube's player was closing PiP about a second after it started (both from fullscreen's system PiP button and from the in-page button), pulling the video back into the inline player. Now `webkitpresentationmodechanged` (mode PiP/minimized), `enterpictureinpicture` and `webkitendfullscreen` (while switching to PiP) are swallowed at window capture before YouTube's handlers see them; while Onlyu's PiP is active (`pipWanted`), `HTMLVideoElement.prototype.webkitSetPresentationMode("inline")` and `document.exitPictureInPicture()` are refused (logged as `PiP guard: suppressed …`). When the user closes PiP / returns, the mode is inline again, the guard clears and YouTube's exit event propagates so the watch page restores. Covered by `scripts/tests/fullscreen.test.mjs`
- [x] PiP guard verified on device for the fullscreen system PiP button (v0.5.0, confirmed by user: "The fullscreen pip now works")
- [x] `fullscreen.js` v0.2.1 (app v0.5.1): the mobile watch page draws its top-right controls (autoplay toggle, CC, gear) with different markup than the desktop player, so `.ytp-subtitles-button` was not found and the PiP button was never inserted on the standard player. `findCCButton()` now prefers visible elements matching text `CC` or a subtitles/captions `aria-label` (plus `.ytp-subtitles-button` and `#movie_player button` scans), the icon is built with `createElementNS` instead of `innerHTML` (avoids Trusted Types failures), button styling is self-contained (44 px inline-flex, white SVG) and independent of `.ytp-button`, and a positioned overlay in `#movie_player` is the fallback when no control anchor exists. The autoplay toggle and all other controls are left in place; the PiP button is inserted immediately before CC. Diagnostics: `PiP button added before CC button (<tag.class aria="…" text="CC">)` or `PiP button added as player overlay (no CC anchor found yet)`; `PiP button: no CC button / control bar / player found yet` if nothing is visible yet
- [x] `fullscreen.js` v0.2.2 (app v0.5.2): v0.2.1 still missed the mobile CC control (custom element without `button[role]`/`ytp-subtitles-button`), so it used the fixed overlay fallback, which sat on top of the autoplay toggle (user screenshot). Now `findCCButton()` scans every visible element in `#movie_player` (and then the document) for `CC` text / caption aria-label / subtitle button class, keeps innermost matches, and walks up to the control-sized clickable box (`controlFor`, size-based so it stops before the toolbar row). The PiP button is inserted as a real sibling immediately before that control, so the row reflows: autoplay toggle — PiP — CC — gear, with no overlap. Button sized 40×40 px, SVG 24 px, 3 px margins; the overlay fallback (only when no CC exists at all) moved to the top-left so it never covers autoplay. Harness covers a custom-classed CC found only by text and asserts autoplay stays first
- [x] `fullscreen.js` v0.2.3 (app v0.5.3): the mobile top bar positions the autoplay toggle separately from the CC/gear controls, so v0.2.2's sibling insertion before CC overlapped the autoplay toggle (user screenshot). After inserting, `layoutPipButton()` now measures the PiP button's `getBoundingClientRect()`, finds any visible same-row control to its left that overlaps or is closer than 10 px (first via `button, [role="button"], [class*="autonav"], [class*="autoplay"], yt-button-shape, label`; fallback size-bounded scan of every element in the player for custom elements), keeps only outermost candidates, and shifts the nearest one left by `overlap + 10 px` using the CSS `translate` property (`!important`) without moving YouTube's controls in the DOM. Re-checked on every sweep and 250 ms after insertion; logged as `PiP spacing: shifted control left by Npx (<control>; left=… right=…, button left=…)`. Harness covers both the specific-selector and broad-scan paths and verifies the PiP button itself is never translated\n- [ ] Confirm on device: PiP icon sits between the autoplay toggle and CC with clear spacing; tapping it enters PiP and stays; PiP keeps playing when the app is backgrounded; exiting PiP returns to a usable watch page
- [ ] Confirm AirPlay route picker in the fullscreen player; captions/quality/controls still usable after PiP/fullscreen; video not duplicated or reloaded

**Exit criteria:** `TESTING.md` §4 passes: PiP from watch page, PiP while backgrounded, AirPlay route picker in fullscreen player, exit returns to a working page.

### Phase 5 — Queue 🟡 (v0.6.0, build 20)

- [x] `QueueStore` (JSON at `Application Support/Onlyu/queue.json`; add/remove/reorder/clear; `advanceAfterEnded(videoId:)`; repeat/shuffle; seeds the playing video as current item)
- [x] `queue-bridge.js` v0.2.0: top-frame-only, Shorts ignored; injects "Play next in queue" / "Play last in queue" as the first two rows of YouTube's three-dot video menu (new `yt-list-view-model` + old `.bottom-sheet-media-menu-item` + watch action-bar `toggleable-list-item-view-model` styles), relaxes the sheet wrapper `max-height` to `none` so it grows without clipping, closes the sheet via the scrim; main-player event tracking (`playing`/`paused`/`ended`/`ratechange`/`timeupdate`/`videoChanged`, throttle 5 s), hash-ignoring SPA navigation tracking, `window.__onlyuQueue.playVideoById/pause/play/seekTo/setRate/getState/sweep`; hover-preview players ignored via the `sticky-player` container check. Live-verified against m.youtube.com (Edge + CDP): both menu styles, sheet expansion, click→scrim close, SPA navigation via synthetic watch anchor, transport controls
- [x] `BridgeMessage`: `.queue(QueueCommand)` with `QueueVideoInfo { videoId, title, channel, duration, thumbnailURL }`; `BrowserController` routes `.queue` → `onQueueAdd`, `.player` → `onPlayerEvent`, and exposes `playVideo(id:)`, `pausePlayback()`, `resumePlayback()`, `seekPlayback(to:)`, `setPlaybackRate(_:)`; `DiagnosticsStore` logs queue commands
- [x] Native queue sheet (`Features/QueueView.swift`): dark large sheet with drag handle, `Queue • n/total` + X, repeat/shuffle + ⋮ "Clear queue"; rows with ≡ drag-reorder, 16:9 thumbnail + duration badge (gold ring + waveform badge on the current row), 2-line title, channel, trailing ⋮ ("Play now"/"Replay", "Remove from queue"); tap a row plays it. Compact `QueuePillView` (`Queue • n/total`, bottom padding 66) appears above YouTube's tab bar while the queue is non-empty and the sheet is closed
- [x] "Add to queue" entry points: YouTube Premium's own labels in the three-dot menu on home lockups, search rows, related videos and the watch action bar ("Play next in queue" / "Play last in queue"); Shorts skipped by design
- [x] Auto-advance on `ended` when the ended video is the queue's current item; never fights YouTube's playlist/autoplay when the native queue is empty or the user wandered to unrelated videos; queue clears when exhausted
- [x] Persist queue (items, order, current item, repeat, shuffle) across launches
- [x] Node harness `scripts/tests/queue-bridge.test.mjs` (fake DOM; menu context/metadata extraction, new + old + action-bar injection, `max-height: none`, marker/TTL/non-video sheet rejection, click → `queue` message + scrim close, preview-player isolation, events, playback + navigation API, passive sub-frames/hosts), added to `scripts/test-scripts.sh`
- [ ] Confirm the queue flow on device (`TESTING.md` §5 rows 5.1–5.13)

**Exit criteria:** `TESTING.md` §5 passes.

### Playback smoothness & scripting overhead (v0.7.0 → v0.8.0, build 22) ✅

- [x] v0.7.0 scripting-overhead pass kept: `fullscreen.js` v0.2.4 (200 ms mutation debounce, throttled `allowPiPAll`, sweep 2 s), `ui-cleanup.js` v0.6.2 (header-scoped "Open App" scan, 750 ms debounce, 5 s `currentSrc` throttle), `queue-bridge.js` v0.2.1 (200 ms mutation debounce, 1 s sweep, skip sheet queries without a menu) — harnesses green
- [x] v0.7.0's codec policy was **wrong on current iOS** and is reverted in v0.8.0: `WebViewConfigurationBuilder` now requires hardware decode only for `av01`/`av1` (HEVC defaults preserved), never for VP9; `codec-guard.js` v0.2.0 no longer hides VP9 or AV1 and only refuses 10-bit VP9 where WebKit reports it and the native policy is inactive (also covers `navigator.mediaCapabilities.decodingInfo`)
- [x] Evidence (2026-12-20, iPhone 14 Pro, iOS 27.4): `VTRegisterSupplementalVideoDecoderIfAvailable` is public since iOS 26.2 and WebKit's GPU process calls it; WKWebView reports VP9 2160p60 8-bit/10-bit as `supported/smooth/powerEfficient = true/true/true` and AV1 2160p60 as false; the official app plays the same video as `vp09` 2160p with 0 dropped frames. v0.7.0's VP9 requirement made YouTube pick `itag 299` (H.264 1080p)
- [x] Build 22 installed on device: Stats for nerds shows `vp09` again in Onlyu (was `avc1` in build 21)
- [ ] Confirm on device (`TESTING.md` §6.7–6.11): quality menu offers 2160p; `vp09` 2160p plays without frame jank for 60+ s; 1440p/2160p SDR and HDR both checked; PiP button and queue menu still work
- [ ] If 2K/4K still stutters: measure `getVideoPlaybackQuality()` + `requestVideoFrameCallback` first. Zero dropped frames with jank points at main-thread work (injected scripts); dropped frames at `vp09` would point at WebKit's decoder and reopen the codec question
- [x] Quality menu offers 2160p and **2K/4K playback is smooth on the iPhone 14 Pro** (user-confirmed 2026-12-20, build 22). `codec-guard.js` no longer hides VP9 and the native policy no longer requires hardware decode for it; VP9 is hardware-decoded by WebKit at 2160p60. Remaining, optional: HDR/10-bit 4K pass and PiP/queue re-check on a 4K video
- [ ] HDR/10-bit 4K: 10-bit VP9 is software on Apple silicon. Record whether it is hidden by the guard (`codec guard: hid 10-bit VP9 …`) or offered; if offered and janky, keep the guard active

**Lesson learned (recorded so it is not repeated):** the app-process `VTIsHardwareDecodeSupported` result is not evidence about what WebKit can decode. WebKit decodes in its GPU process, and since iOS 26.2 any app can call the public `VTRegisterSupplementalVideoDecoderIfAvailable`, which WebKit already does. Always probe inside the WKWebView (`navigator.mediaCapabilities.decodingInfo`, `MediaSource.isTypeSupported`) on the actual device before changing codec policy. Hiding a codec is never a safe fallback: YouTube has no H.264 above 1080p, so hiding VP9 silently caps quality.

### Miniplayer — Stage 2 dual-webview shell (v0.9.9, build 32) ✅ confirmed on device 2026-12-20

Goal: the YouTube-app behaviour of shrinking a playing video into a floating card at the bottom-right while the rest of YouTube stays usable — without touching YouTube's HTML5 video.

**Final design (v0.9.9, confirmed on device 2026-12-20):** two `WKWebView`s. The browse web view stays on home/browse and is never navigated by a video open; `watch-router.js` intercepts `/watch` taps and posts `openWatch`; native creates/reuses a watch web view loaded directly with `/watch?v=<id>` and presents it full-screen over browse. The miniplayer is that watch web view **resized by Swift** to the card frame (`min(58vw,300px)` 16:9, bottom-right above the tab bar, radius 12) over the untouched home page; tapping the card grows the same watch web view back to full screen (watch page still mounted — playback never stops, no reload); close/back dismisses the watch web view and reveals home exactly as left. `miniplayer.js` v0.6.0 only toggles card CSS/post messages; no navigation happens. The device-confirmed log path: `browse tap → openWatch <id>` → `open <id> (browse-tap)` → `enter from native` / `card active` → `miniplayer card frame WxH` → tap card `card closed (expand)` → `expanded watch view (miniplayer-expand)`; close → `dismissed (miniplayer-close)`.

**Card-tap fix (`miniplayer.js` v0.6.1, installed on build 32 — confirmed on device 2026-12-20):** tapping the card body initially did nothing because the `.onlyu-miniplayer-tap` overlay div lived inside `#movie_player`'s stacking context, below YouTube's `#player-control-overlay` touch surface (`div.player-controls-background`), which consumed the tap first. The overlay div is removed. A window-capture tap detector (pointer + touch fallback + click fallback) runs before YouTube's handlers only while the card is active; it ignores taps whose target is a control (top-controls portal autoplay/CC/gear, Onlyu pause/close/PiP/chevron, YouTube play/pause/miniplayer UI, generic interactive elements and open menus/dialogs) and leaves those events untouched, otherwise calls `expand('card-tap')`. Control taps keep working; body taps log `card tap expand (…)`; ignored control taps log `card tap ignored (… control=…)`. Harness `miniplayer.test.mjs` covers body tap, control exclusion, open-menu guard, drag/outside/inactive, click fallback and touch fallback.

**Why not single-webview (v0.9.5–v0.9.8, all failed on device):**
- v0.9.5 synthetic body-level `<a href="/">` hard-loaded home (`Page loads finished: 1`, card lost).
- v0.9.6 in-app Home link wasn't found (mobile Home is a pivot-bar custom element, not a visible anchor) and left the card on watch.
- v0.9.7 route tracking only ran while active, so home→watch was first noticed after entering and closed the card as "opened another video".
- v0.9.8 `history.back()` did return home in-app with the card still active — but diagnostics (`card player node replaced and tracked player gone; adopting current player`, `rect=153,695 228x0`, then `card video changed … → <feed preview>`) proved **YouTube tears down the watch `#movie_player` when its SPA leaves watch for home**, and the home page only has an empty 0-height player box that later plays a feed preview. A single page cannot keep the playing video alive across that route change; only keeping the watch page mounted in its own web view (Stage 2) can.

Original goal (for history): the YouTube-app behaviour of swiping down from the top-left of a playing video to shrink it
into a floating card at the bottom-right while the rest of YouTube stays usable — without touching
YouTube's HTML5 video.

How the reference apps do it:
- The iOS YouTube app uses a native UIKit miniplayer (not reusable in a web wrapper).
- YouTube's desktop web *Miniplayer* reparents the same `#movie_player` into `ytd-miniplayer`
  (verified live: `display:flex`, `ytd-app[miniplayerIsActive]`, the player moves into the card).
- WebKit's player already ships the visuals: `movie_player.setMinimized(true)` adds
  `ytp-player-minimized` and shows `ytp-miniplayer-ui` (scrim, close, play/pause, prev/next,
  progress, expand). `m.youtube.com` does not mount `ytd-miniplayer`, but it does give the watch
  player a body-level `#player-container-id.sticky-player`.

Implemented (single web view, chrome-only entry point as of v0.9.2):
- [x] `miniplayer.js` v0.7.3–v0.7.5: **watch page scrolls like a document — ✅ confirmed working on device 2026-12-21** (user: "Awesome job that worked"). v0.7.3 restores YouTube's base in-flow geometry for the body-level `#player-container-id.sticky-player` (`position: absolute; top: 48px; height: auto`, inline scroll-time `top/height/transform` neutralised, `header-in-player` → `top: 0`), so the player and its top-controls portal/chevron scroll under the header and out of view while playback continues. v0.7.4 tried to unpin the separate “All / From channel / Related / For you” chips row but targeted the inner `ytm-chip-cloud-renderer.chip-bar`, which never carries the pinned classes, and had no effect (user screenshot showed the row still pinned). v0.7.5 targets the real outer `ytm-related-chip-cloud-renderer` from YouTube's mobile bundle/stylesheet, forces it `position: static; height: auto; opacity: 1; pointer-events: auto; transform: none; z-index: auto`, and neutralises `.related-chips-slot-wrapper` / `.slot-open` `translateY(-48px)`, making the row an always-visible in-flow row at the top of the related section that scrolls with the page. Both rules are scoped `html:not(.onlyu-miniplayer) body:not(.page-shorts)` so the card and Shorts keep their pinning. No native changes. Harness `miniplayer.test.mjs` §12b; manual check TESTING 8.9b.
- [x] `miniplayer.js` v0.7.2: **chevron works on paused videos** — replaced the "must be playing" entry gate with `canEnterMiniplayer()` (allows playing/paused/buffering, refuses ended/cued/unstarted with `not-playable`). Entry never calls `play()`/`pause()`, so the paused frame stays paused and the card renders its Play glyph from the real `<video>` state; the existing card button resumes via `player.playVideo()` / `video.play()`. No native changes. Harness §3 + §3b added; installed and **confirmed working on device 2026-12-20** (user: "Awesome job that worked great"; TESTING 8.4a confirmed; 8.4b ended/cued refusal covered by harness §3).
- [x] `miniplayer.js` v0.7.0 + v0.7.1 + `BrowserController` card chrome: **YouTube-app-style card — video + two big buttons** — mirrors the YouTube app miniplayer: solid opaque black 16:9 card with 18pt continuous corners; all watch-page chrome hidden in card mode (`#player-control-overlay`, `.player-controls-content`, the Onlyu top-controls portal, `.ytp-miniplayer-ui`, sibling overlays) including over `fullscreen.js`'s `:has()`/portal rules; two 33vh translucent dark circle buttons (pause/play top-left, close top-right, large white glyphs) in a fixed body-level layer above the player. Learned: (1) the old card-mode hide rule also matched `.onlyu-miniplayer-controls`, so the buttons never showed; (2) desktop `.ytp-*` selectors do not hide the mobile watch chrome; (3) the card is only reliably driven by its tracked `state.cardPlayer`/`state.cardVideo` — `getMainPlayer()` selectors (e.g. `sticky-player`) can stop matching; (4) the `<video>` element is authoritative for the play/pause glyph and document-level capture media listeners survive video replacement. Harness §12b–e added; **confirmed working on device 2026-12-20** (user: "Awesome job!").
- [x] v0.9.9 (build 32) + `miniplayer.js` v0.6.1: **card-tap expand fix** — removed the `.onlyu-miniplayer-tap` overlay (below YouTube's overlay touch surface); replaced with a window-capture tap detector that expands on card-body taps only and leaves autoplay/CC/gear/pause/play/close/menu taps untouched. Harness updated; installed and **confirmed working on device 2026-12-20**
- [x] v0.9.9 (build 32): **Stage 2 — dual-webview shell (Step A + Step B)** — build 31 logs proved single-webview navigation destroys the watch player. Browse WKWebView stays on home; `watch-router.js` intercepts `/watch` taps → native creates/reuses a watch WKWebView over browse; watch back/home → `watchExit` dismisses. Miniplayer v0.6.0 = watch web view frame animated by Swift to the card frame over the untouched home (no navigation), tap card → `action:"expand"` grows the same watch view back in place, close → dismiss reveals browse unchanged. Role bootstrap in config, per-webview bridge/rules, background keeper & queue routed to active playback webview. Harness updated + new watch-router harness; **confirmed working on device (build 32, 2026-12-20)** — the user reported the full flow works perfectly
- [x] v0.9.8 (build 31): **Stage 1 fix 3** — `miniplayer.js` v0.5.3: build 30 logs showed home returned in-app with card active but invisible on home and `card video changed` to a feed preview id. Card CSS + `applyCard` now force display/visibility/opacity on container/player/video (sheet + inline `!important`); `enter()` snapshots container/player/video and `applyCard` keeps the tracked nodes (`card player node replaced …` log) so a home preview player cannot hijack the card; throttled `card home:` diagnostics log computed display/visibility/opacity/rect/minimized/video/hit-test while on browse. Harness §33–35 added; build 31 installed for device test
- [x] v0.9.7 (build 30): **Stage 1 fix 2** — `miniplayer.js` v0.5.2: build 29 logs showed `no in-app home link found` (no navigation) and `card closed` 1 s later because `checkNavigation` only ran while active and the home→watch route was first noticed after entering. Sweep now runs `checkNavigation` always + nav listeners on window too; a pending `returnTo` transition for the same `state.watchHref` re-applies the card instead of exiting; `history.back()` is preferred whenever `fromHistory` (including home); `clickInAppLink` scans pivot-bar/tab/title/aria Home controls, resolves labels to controls, dispatches MouseEvent, and logs candidate diagnostics when none match. Harness §29–32 added; build 30 installed for device test
- [x] v0.9.6 (build 29): **Stage 1 fix** — `miniplayer.js` v0.5.1: build 28 device logs showed the synthetic body anchor to `/` hard-loaded home (`Page loads finished: 1`, card lost). Home returns now click YouTube's own in-app Home link (`a[href="/"]` in pivot bar/header inside `ytm-app`) → router-handled SPA; non-home targets use `history.back()` with in-app Home fallback; no SPA-safe route → stay on watch (never hard-nav); `sessionStorage` marker logs `page reloaded while miniplayer was active (card lost)` if a reload ever happens; `checkNavigation` logs every URL transition. Harness §25–28 added; build 29 installed for device test
- [x] v0.9.5 (build 28): **Stage 1** — `miniplayer.js` v0.5.0: card widened to `min(58vw, 300px)` (landscape `min(34vw, 280px)`); minimizing returns to the browse page the video was opened from (remembered href + scrollY; `history.back()` when the watch page was pushed directly from it, SPA anchor nav otherwise, `/` when no browse history) with scroll restore; `expand()` on a browse page keeps the card through the SPA navigation and unpins only when the watch page lands (1.8 s fallback); `state.videoId` follows auto-advance. Harness §18–24 added; awaits device check of whether YouTube's SPA preserves the home DOM/scroll (if not, Stage 2 = dual webview)
- [x] `miniplayer.js` v0.4.1 (document end, top frame only): `window.__onlyuMini` `enter()/exit()/expand()/isActive()/state()` (swipe API removed); `html.onlyu-miniplayer` pins `#player-container-id` bottom-right; observers + 700 ms sweep keep the card alive across SPA navigation and close it if YouTube tears the player down
- [x] Top-left chevron button (`[data-onlyu-miniplayer-chevron]`): inserted as the first control of the player's top row (overlapping YouTube control shifted right via `translate`; overlay fallback when no row exists); `z-index: 2147483100` above YouTube overlays and the PiP button; all press events swallowed in capture so YouTube never shows the scrub bar/pause/skip controls; hidden while the card is active; re-applied after navigation and player re-renders
- [x] App-style card controls when YouTube renders no `ytp-miniplayer-ui` (mobile web has no `setMinimized`): round pause/play (glyph follows `play`/`pause`/`ended`), round close (stops playback), tap the card body to expand; YouTube watch overlays hidden inside the card
- [x] `fullscreen.js` v0.2.5: `isOnlyuControl()` guard in `layoutPipButton` / `shiftControlLeft` / CC scan so the PiP spacing pass never moves the chevron or card controls; `.onlyu-pip-overlay` moved to top-right; harness covers the chevron not being shifted
- [x] Native swipe removed: `MiniplayerSwipeRecognizer.swift` / `MiniplayerGestureCoordinator` deleted; `BrowserController.enterMiniplayer()/exitMiniplayer()` remain for diagnostics
- [x] Debug builds set `WKWebView.isInspectable`; no private KVC outside the guarded media-policy keys
- [x] `scripts/tests/miniplayer.test.mjs` (chevron tap → card, no swipe API, pause/play/close/tap, player followed, off-host silence) and `fullscreen.test.mjs` (chevron untouched); all seven harnesses and unsigned build green
- [x] `scripts/run-device.sh` honours `ONLYU_LAUNCH=0` (install only; `devicectl launch` starts a stopped-at-debugger instance)
- [x] `fullscreen.js` v0.2.7 (2026-12-20): **playback-controls auto-hide, installed and accepted by the user.** One `html[data-onlyu-playback-controls="shown|hidden"]` state now owns YouTube's playback chrome (pause / play / skip / scrub) and the top-controls portal together. Root cause of the old always-on controls: `.player-controls-content:has(> [data-onlyu-top-controls])` was forced permanently visible to keep the portal usable, which also defeated YouTube's autohide, while the portal had a separate `data-onlyu-top-shown` rule that hid it on a video tap. v0.2.7 hides both groups with the root state (`opacity:0; visibility:hidden; pointer-events:none` on the overlay content, plus `pointer-events:none` on every descendant because a parent `pointer-events:none` does not stop children that set `auto`), shows both on a short video tap (on release, ≤12 px movement, ≤800 ms) or a control press, and auto-hides after **1200 ms** while playing. Paused / ended keeps both visible; resuming re-arms the timer. Holding a control, dragging the scrubber or leaving a playback/options menu open suspends the hide (250 ms retry). The miniplayer card is left to its own controls. `fullscreen.test.mjs` gained real-timer coverage for all transitions plus tap/swipe/control cases; all harnesses and the unsigned build passed. Docs: USERSCRIPTS §3.9, ARCHITECTURE "YouTube mobile watch player: what we learned", TESTING §8.0–8.0c.
- [x] v0.9.4 (build 27): top-controls PORTAL (`fullscreen.js` v0.2.6) as the last child of `.player-controls-content` inside `#player-control-overlay`, painted above `div.player-controls-background`; the real autoplay/CC/settings buttons are moved into it (capture-phase press isolation), PiP + chevron are portal children; re-homes on re-renders; overlay-subtree + `hit=self` diagnostics; `miniplayer.js` v0.4.1 finds the portal under the player container too.
- [x] v0.9.3 (build 26): shared top-controls layer (`fullscreen.js` v0.2.5) — autoplay, CC, settings, PiP and the chevron pinned over the video inside `[data-onlyu-top-controls]` (z 2147483000) with YouTube's own top bar hidden; a press on the video hides the row for that touch; hit-test + press diagnostics; chevron joins the layer and activates on click or touchend (`miniplayer.js` v0.4.0). Embedded player only; native fullscreen unchanged.
- [x] Device check (user-confirmed 2026-12-20, build 27): tapping the chevron opens the card; tapping chevron / CC / settings / autoplay / PiP runs each control's own action with no scrub bar; tapping the video still shows the scrub bar; the native fullscreen player (`webkitEnterFullscreen`) is unchanged

**History / lessons.** (1) A "tracking" pan whose `gestureRecognizerShouldBegin` returned false never saw movement — a real `UIPanGestureRecognizer` was needed. (2) With a real pan, left-side swipes failed the 14 pt drift limit and the 70 pt distance; widening it let top-left swipes work but the feature was still fragile, so in v0.9.2 the swipe was **removed** in favour of the chevron. (3) Build 24's chevron bug: `fullscreen.js`'s PiP spacing pass shifted the chevron 45 px left off-screen; every Onlyu control must be excluded from every other script's layout scans (`isOnlyuControl`). (4) Build 23 launch crash: unguarded KVC `inspectable` on `WKWebViewConfiguration`; public `WKWebView.isInspectable` is the correct API. (5) Build 25: the chevron was visible but the tap never reached it — the mobile player's autohiding top bar was non-interactive, so every top-row tap (chevron, CC, gear, autoplay, PiP) was hit-tested to the video surface; fixed in build 26 with the shared top-controls layer (`fullscreen.js` v0.2.5). (6) Build 26 still failed: the layer sat inside `#movie_player` (a lower stacking context) while YouTube's `div.player-controls-background` touch surface lives in `#player-control-overlay > .player-controls-content` and paints above it, so every control was still hit-tested to the background; and the CC/autoplay/gear controls live inside the overlay, not `#movie_player`, so the scan found none. Build 27's **portal** — an empty `[data-onlyu-top-controls]` div as the LAST child of `.player-controls-content`, with the real YouTube buttons moved into it — paints above the background in the same stacking context and is hit-tested `self` for all five controls. **Confirmed working on device (build 27).** See ARCHITECTURE "YouTube mobile watch player: what we learned".
(7) Single-webview miniplayer attempt (v0.9.5–v0.9.8): synthesizing in-app navigation to home is fragile (body anchors hard-load, Home controls are custom elements, route events lag), and even when an in-app `history.back()` returns home without reload, YouTube destroys the watch player node on leaving `/watch` and puts a 0-height preview player on home — the playing video does not survive. **Do not retry single-webview home navigation for the miniplayer.**
(8) The working architecture mirrors the native YouTube app: browse web view stays mounted on home; a separate watch web view owns `/watch` and its player; miniplayer = the watch web view itself resized to the card frame over browse. No page navigation happens on minimize/expand.
(9) Intercept video opens in the browse web view at capture phase on `/watch` anchors and post `openWatch` to native (`watch-router.js`). Do not let browse navigate to `/watch` (the home DOM would be replaced); native also cancels any hard `/watch` main-frame navigation or popup in browse as a safety net.
(10) Role bootstrap (`window.__onlyuRole` at document start) lets the same injected scripts behave differently in the browse and watch web views; scripts now install twice (once per web view), and diagnostics show combined install counts.
(11) Watch page back: direct-loaded `/watch` has no useful history, so watch-router.js swallows Back/Home controls and posts `watchExit`; native also adds a left-edge pan and cancels history back/forward leaving `/watch`. Confirmed working on device (build 32).
(12) Playback-controls visibility must have a single owner (`fullscreen.js` v0.2.7). Forcing `.player-controls-content` visible to keep the portal alive inadvertently kept YouTube's pause / play / skip controls on screen forever, and a separate portal show/hide rule meant a video tap hid the top row while the playback chrome stayed up. Hide/show YouTube's overlay content and the portal from one root attribute; tap-to-show belongs on release so a scroll/swipe that starts on the video does not flash the controls; keep the controls up while paused; suspend auto-hide while a control is held or a menu is open.
(13) Unpinning YouTube's watch-page chrome is two independent fixes (v0.7.3 → v0.7.5, confirmed on device 2026-12-21). The **player** is a body-level `#player-container-id.sticky-player` held by YouTube's always-on `.player-container.sticky-player { position: fixed; top: 48px }`; YouTube's base `.player-container` is `position: absolute; top: 48px` and `ytm-watch` already reserves the space, so forcing absolute/in-flow with `!important` overrides on inline `top/height/transform` makes it scroll away without a gap. The **chips row** is a different mechanism: the outer `ytm-related-chip-cloud-renderer` (not the inner `ytm-chip-cloud-renderer.chip-bar`) is `position: sticky; height: 0; opacity: 0` and gets `chips-fixed-positioning` + `chips-visible` plus a `.related-chips-slot-wrapper.slot-open` `translateY(-48px)`; making the outer node static, `height: auto`, visible and neutralising both transforms puts the row in normal flow. v0.7.4 failed silently because it targeted the inner chip-bar, which never receives those classes — verify the node that actually carries the classes against the live YouTube DOM/stylesheet, and have the harness assert the real selector. Both rules must be scoped out of `html.onlyu-miniplayer` (the card pins the same player container) and `body.page-shorts`.

**Stage 2 was built after Phase A failed (v0.9.9, build 32) and confirmed on device:** the watch
web view keeps the watch page mounted; minimizing/expanding is a Swift frame animation, not a
navigation. This was originally listed as the Phase B fallback — it is now the implementation.

### Playback and queue reliability (Stages 1–4)

Goal: playback stops only when the user or a call stops it, resumes when it should, and moves through the queue like the YouTube iOS app. Each stage gets a phone check before the next one starts.

**Decisions:** PiP stays button-only. The lock screen gets previous/next. A video played outside the queue becomes the current item and the queue continues after it. Yielding audio to other apps such as Spotify is out of scope.

- [x] **Stage 1 — Play/pause intent** ✅ 2026-12-24. Only real play/pause controls count as a user pause; interruptions and returning to the app resume correctly. `TESTING.md` §16.
- [x] **Stage 2A — Audio ownership and handoff** ✅ 2026-12-24. Losing headphones pauses and stays paused; quick returns, PiP and closing a video no longer leave the wrong player in control. `TESTING.md` §17.
- [x] **Stage 2B — Queue** ✅ 2026-12-24. Rules moved to `QueueCoordinator`; fixes for adding from Home, shuffle, detours, unplayable videos, menus and drag; queue advances keep the miniplayer, PiP or background. `ARCHITECTURE.md` §7, `TESTING.md` §18.
- [x] **Stage 3 — Lock-screen controls** ✅ confirmed by the user on the phone. `TESTING.md` §19.
  - New `Onlyu/App/NowPlayingCenter.swift`: one owner for the `MPRemoteCommandCenter` / `MPNowPlayingInfoCenter` code now duplicated in `NativeAudioHandoff` and `WebFallbackRemoteControl`, plus artwork.
  - Next: the queue through `QueueCoordinator`, then YouTube's up-next video. Previous: restart if more than 3 s in, otherwise the previous queue item.
  - Play after the end replays from the start.
- [x] **Stage 4 — PiP, fullscreen and miniplayer** ✅ confirmed by the user on the phone (build 44). `TESTING.md` §20. The third item is logging only; fix it if the log shows a wrong call.
  - Allow the PiP button in native fullscreen. About 300 ms after it starts, keep PiP if the app is still active, or exit to audio if it is leaving.
  - Changing tabs while a video loads waits for the miniplayer's confirmation, not a fixed 0.7 s.
  - System pauses in fullscreen or PiP that look like the user's: add logging first, fix only if the phone confirms it.

Known limits: the 500 ms loops that reclaim the audio session also run during calls, so a call may still be contested on videos using native audio. Adding to an empty queue after a video has finished but is still open doesn't start the new video.

**Follow-up (build 45, `fullscreen.js` v0.3.1):** the first tap on a new video could show only the miniplayer and PiP buttons, because YouTube creates its controls overlay on that tap. Fixed and ✅ confirmed by the user on the phone 2026-12-24. `USERSCRIPTS.md` §3.10, `TESTING.md` §21.

**Follow-up (builds 57–58, `background.js` v0.9.7):** locking during PiP no longer leaves playback paused, and inline and miniplayer video keep playing through lock and unlock without switching to the native audio player. The user reported it seemed to work on the phone 2026-12-25; no log reviewed. `ARCHITECTURE.md` §7, `TESTING.md` §32–§33.

### Phase 6 — Hardening, diagnostics & polish

- [ ] Diagnostics sheet: app/build, script versions installed, content-rule compile status + rule count, prune/dismiss counters, SSAI seen, current URL, video present, last log lines, "Reload page", "Copy diagnostics"
- [ ] `os_log` category per subsystem (`web`, `bridge`, `ads`, `bg`, `pip`, `queue`) so Console.app / `devicectl` logs are usable without a debugger
- [ ] Selector/key cleanup pass using Web Inspector on the device; remove dead selectors; keep tables at the top of each script
- [ ] Performance pass: launch time, scroll smoothness, memory after 20 minutes of playback, battery drain in background audio. One stage per build, each confirmed on the phone before the next:
  - [ ] Stage 0: baseline on build 58 (Web Inspector timelines for both web views; battery over 20 minutes inline and locked; `candidate posted` count over about 10 videos)
  - [x] Stage 1 (build 59): same result, less work in `adblock.js`, `fullscreen.js`, `miniplayer.js`, `ui-cleanup.js` (TESTING.md §34). Passed on the phone 2026-12-25
  - [x] Stage 2 (build 60): `page-idle.js` rests timers in the covered web view; skip button placement in the background (TESTING.md §35). Passed on the phone 2026-12-25
  - [x] Stage 3 (build 61): lock-screen loop slows to 2 s after 30 s without activity (TESTING.md §36). Passed on the phone 2026-12-25
  - [x] Stage 4 (build 89): fewer lock-screen writes, slower player updates when nobody sees them, the video page rests under native full screen, usage logging (TESTING.md §62). Installed 2026-12-29; the build 88 baseline was skipped
  - [ ] Stage 5 (build 90): 480p while locked, 1440p/2160p steps down after 15 s in the card or PiP, at most 1080p in Low Power Mode or `serious` heat (a hand pick wins). Built, phone check open (TESTING.md §63)
  - [ ] Stage 6: only what the measurements call for
- [ ] Always native, faster opens, smoother movement (TESTING.md §64):
  - [ ] Stage 1 (build 91): start without the page, thumbnail and title on tap, second try for a late stream, start steps in the log. Built, phone check open
  - [ ] Stage 2 (build 93): the page's own data stands in at 1080p and below when YouTube's stream is refused or late; a blocked video is skipped while locked, stays queued, stops after three. Test W passed on the phone (build 92, TESTING.md §65). Refused passed on the phone; Slow failed on a video without VP9, fixed in build 94 and passed there; the locked queue check is open (§66)
  - [ ] Stage 3, build 96: live, protected and failing videos under Onlyu's controls over the page's picture. Built and checked in
    the simulator; phone checks in TESTING.md §67
  - [ ] Stage 3, build 97, only once 96 passes on the phone: remove "Use web player", the "Always use native player" setting, the page's
    native button and the takeover messages
  - [ ] Stage 4: the miniplayer as the native player alone, interruptible springs, rest page scripts under native
- [ ] Rotation, Dynamic Island/notch layout, and status-bar/background colour checks
- [ ] Watch-page "Sponsored" row: add `inFeedAdLayoutRenderer` / `adSlotAndLayoutMetadata` to `adblock.js`'s `FEED_AD_RENDERER_KEYS` (documented in USERSCRIPTS §1.3) and verify it disappears from the related list on a video with promoted rows
- [ ] Write the 7-day re-sign reminder/workflow (see `SETUP.md`) and do one full re-sign cycle to prove it

**Exit criteria:** full `TESTING.md` run passes on the physical iPhone; diagnostics screen explains the state of every module.

### Phase 7 — Later ideas (not committed)

- SponsorBlock (segment skip via `sponsor.ajay.app` API) and DeArrow
- Optional "Enhanced Player" experiment behind a setting, with automatic fallback — only if YouTube ever makes direct playback stable again
- Chromecast via Google Cast SDK (needs a playable URL, so depends on the above)
- Share extension / Shortcuts intent to enqueue links from other apps
- "Open in Safari" link action
- iPad layout polish

#### Native AVPlayer video player — Plan (Approach A: hybrid, started 2026-12-21) ❌ Phase 0 NO-GO (2026-12-21; spike code dormant)

#### 1. What this is (and is not)

**Is:** an optional native playback engine for the watch screen. The watch `WKWebView` still loads
`/watch?v=<id>` and keeps YouTube's title, channel, description, comments, recommendations, chapters,
playlists and account UI. The native `AVPlayer` renders the video frames and plays audio in the exact
rect where YouTube's `<video>` sits, including inside the miniplayer card. If extraction or playback
fails, the watch page falls back to YouTube's own `<video>` at the same clock position.

**Is not:** a native watch-page rebuild, a new feed/search UI, or a replacement of the web player as
the default until Phase 2 proves parity and reliability. The current web player remains the fallback
and the default while the feature is behind a flag.

**Relationship to existing code:** `NativeAudioHandoff.swift` + `native-audio.js` already solve
audio-only extraction, multi-client InnerTube fallback, URL probing, headers/cookies, Now Playing,
remote commands and audio-session ownership. Those pieces get extracted and generalized; the audio
handoff remains as-is until the native video player fully owns playback.

**Changes to existing decisions:**
- D4 ("PiP/fullscreen come from iOS's system player, not an `AVPlayer` we own") applies only while
  native video is off; when native video is active, PiP/fullscreen/AirPlay come from the native player.
- Phase 7 "custom player add-on" is promoted to this dedicated workstream, still gated by fallback
  and only promoted to default in Phase 2.

---

### 2. Target architecture

```
browse WKWebView (home/search, untouched)
   │
watch WKWebView (YouTube /watch UI, transparent over the player rect in native mode)
   ├─ native-video.js: stream/metadata capture, player-rect reporting, control translation,
   │                   fallback coordination, web-video hiding
   │
   ▼  JS ⇄ Swift bridge (onlyu)
BrowserController
   ├─ NativeVideoPlayer (AVPlayer + AVPlayerLayer / AVPictureInPictureController)
   │    ├─ StreamResolver (shared with NativeAudioHandoff)
   │    ├─ composition builder (video-only + audio-only) / muxed item
   │    └─ PlaybackAudioSession, MPNowPlayingInfoCenter, MPRemoteCommandCenter
   ├─ native layer sibling view positioned behind the transparent watch web view
   └─ watch lifecycle: open, expand, miniplayer frame, dismiss, queue advance, fallback
```

Layout approach to validate in Phase 0: place the native player view **below** the watch web view
sibling in `BrowserRootView`; make the watch web view non-opaque with a clear background and hide
the web `<video>` pixels via CSS in native mode so YouTube's DOM controls (top-controls portal,
captions, touch surface) still receive touches and draw over the native video. If WebKit compositing
prevents this, fall back to a native layer above the web view with either a native control overlay or
touch pass-through; decide with a device test, not by assumption.

---

### Phase 0 — Feasibility spike (throwaway, flag-gated, no user-facing change) ❌ NO-GO (device-confirmed 2026-12-21; spike code dormant)

**Goal:** prove that the iPhone can resolve and play YouTube video streams natively with acceptable
quality, seeking and throughput, and that the transparent-web-view overlaying works. No production
wiring.

#### Tasks

- [x] **P0.1 — Generalize format extraction in a spike copy/path** (implemented in `NativeVideoSpike.resolve` / `extractFormats`, logs per-client audio/video/muxed summaries)
  - Reuse the existing `NativeAudioHandoff` alternate-client loop (`youtubei/v1/player` with
    IOS_PRODUCER, ANDROID_VR, VISIONOS, ANDROID, IOS, WEB_EMBEDDED_PLAYER, TVHTML5) and cookie/header
    handling.
  - Extend `AltFormat` beyond audio: keep `video/mp4` muxed (itag 18/22) and adaptive H.264 video
    (itag 134–137), plus `audio/mp4` AAC (itag 139/140). Log a full per-client format table
    (itag, mime, codecs, bitrate, width/height, fps, `hasN`, URL/cipher presence, `serverAbr`).
  - Keep rejecting `signatureCipher` URLs for now; record how often that is the only option.
- [x] **P0.2 — Native playback probe** (implemented: diagnostics → Native video spike → Test A muxed / Test B composition / Run A then B; device results pending)
  - Hidden debug screen (launch env flag / diagnostics button) that opens a video id natively:
    - Test A: muxed MP4 URL directly in `AVURLAsset`/`AVPlayerItem`.
    - Test B: adaptive H.264 video-only URL + AAC audio-only URL combined with `AVMutableComposition`
      (async `loadTracks`, insert video + audio time ranges, `AVPlayerItem(asset: composition)`).
    - Test C (only if B is fragile): local HLS/fMP4 playlist or `AVAssetResourceLoaderDelegate`
      byte-range proxy as fallback design; record effort/result but do not build fully in Phase 0.
  - Verify: ready-to-play, playback, seeking (including large jumps), duration, end-of-playback,
    background/lock-screen continuation, PiP via `AVPictureInPictureController`, AirPlay/route change,
    memory/CPU/thermal, and behavior at 360p/720p/1080p.
  - Measure real throughput on URLs with/without `n=` (nsig throttling) at 1080p. If throttled below
    usable bitrate, record whether a client that returns clean URLs is consistently available, or
    whether an nsig solver/proxy is required; do not silently accept slow playback.
- [x] **P0.3 — Overlay/compositing spike** (implemented: `native-video.js` reports rect, hides web video, makes player containers transparent; `BrowserController` mounts `NativeVideoSpike.surfaceView` below the clear watch web view; device visual check pending)
  - Put a native `AVPlayerLayer` behind a transparent watch `WKWebView`, hide the page `<video>`
    pixels, and confirm: YouTube controls/touch surface receive taps; captions/top-controls draw
    above the native frame; video is not blanked by WebKit; rotation/safe-area rects match; audio
    comes only from the native player.
  - Measure how to get the player rect reliably from JS (`getBoundingClientRect` + `devicePixelRatio`
    + scroll + orientation).
- [x] **P0.4 — Conflict audit** (implemented: `window.__onlyuNativeVideoActive` makes `native-audio.js` v0.2.3-spike stand down; web `<video>` paused + muted in overlay; exclusive session activated by the spike and restored on stop)
  - Confirm no double audio when `NativeAudioHandoff` and `background.js` handoff are active; native
    video mode must set a page flag that makes the audio handoff stand down.
  - Confirm web `<video>` is paused + muted (or hidden without decoding) in native mode.
  - Confirm audio-session takeover (`PlaybackAudioSession` exclusive mode) and Now Playing work with
    the video player, including lock-screen play/pause/scrub.
- [x] **P0.5 — Go/no-go report** → **NO-GO** (results below)
  - Log results to diagnostics; summarize per-client format success rate and failures
    (SABR-only, cipher-only, live, age/members-restricted, Shorts).
  - Write the spike results into this plan/`docs/PLAN.md` before starting Phase 1.

#### Phase 0 exit criteria

- On device, at least one of Test A (muxed) or Test B (video+audio composition) plays, seeks, locks
  and Pip's reliably for common non-live videos, at a quality at least matching today's web player
  for the same network (or a documented acceptable lower cap, e.g. 1080p H.264).
- Overlay approach is proven on device with YouTube's own controls still working.
- Known failure classes have a deterministic fallback path (no direct URL, unsupported codec,
  cipher/SABR-only, live stream, expired URL).
- If Test A/B cannot reach acceptable quality/throughput, stop and keep the current audio-only handoff
  + web player; do not proceed to Phase 1 on a broken premise.

**Estimated change surface for Phase 0:** temporary debug controller + extraction logging; no
changes to default launch behavior.

---

### Phase 0.1 — Diagnostics after the alt-client anti-bot failure (2026-12-21) ✅ done → no-go

Device run of Phase 0 showed all 7 alternate InnerTube clients returning `LOGIN_REQUIRED`
("Sign in to confirm you're not a bot") / `WEB_EMBEDDED_PLAYER ERROR` for a page that played
fine in the web player; the overlay transaction itself worked (rect `393x221@0,48`, enter/mount/
exit/unmount, web resumed). Phase 0.1 adds:

- [x] Page-captured player response: `native-audio.js` stores `window.__onlyuPageFormats`
  (all audio/video/muxed/other formats, direct-url/cipher/n flags, `serverAbr` + host) and
  `native-video.js` exposes it in `context()`. `NativeVideoSpike.resolve` logs it and puts the
  page's formats first (client `PAGE`) so direct URLs from the page's own successful request can
  feed Tests A/B without alt-client calls.
- [x] Cookie/session diagnostics: logs total/relevant cookies, header bytes, relevant domains,
  page `loggedIn` / `sessionIndex`.
- [x] More alt-client variants: `WEB` (uses the page's full `INNERTUBE_CONTEXT` + client
  version/apiKey), `MWEB`, `TVHTML5_SIMPLY_EMBEDDED_PLAYER`, `ANDROID_TESTSUITE`.
- [x] Decoupled local clip tests: bundled `native-video-test.mp4` (muxed), `native-video-test-video.mp4`
  + `native-video-test-audio.m4a` (composition); Diagnostics buttons **Test L** / **Test L2**
  validate the native layer/audio/overlay independently of YouTube extraction.

### Phase 0.2 — Direct-URL 403 investigation (2026-12-21) ✅ done → no-go

Device run of Phase 0.1 showed: Test L/L2 native mechanics + overlay pass; page response is
SABR-only for adaptive formats (75 adaptive, 0 direct URLs), with only progressive muxed itag 18
(360p, direct URL, `n=1`) whose native probe returned 403; all 11 alt clients failed
(`LOGIN_REQUIRED` / HTTP 400 / 403) despite 43 relevant signed-in cookies.

Phase 0.2 adds:
- [x] Media probes/AVURLAsset headers now include the page cookie header + `Accept` /
  `Accept-Language` (`mediaHeaders`), and probe logs show `cookie=1/0` and `keys=[…]`.
- [x] Direct page-format URLs log host/length/query-parameter names (no values); first direct
  muxed/video/audio formats are also fetched from **inside the page** (`native-video.js`
  `probeMediaURL`, `mode:'cors', credentials:'include'`) and logged as `page fetch probe result …`
  so the page-session fetch can be compared with the native `URLSession` probe.
- [x] `NativeVideoMessage`/bridge/diagnostics handle `nativeVideo` `urlProbe` results.

If itag 18 is still 403 with cookies or only 360p is available, Phase 0 is a no-go for the
native AVPlayer video path unless SABR/PoToken work is pursued.

Device results pending. If the page response is SABR-only everywhere, that is the Phase 0
go/no-go point for the native AVPlayer path.

### Phase 0 results (device-confirmed 2026-12-21) — NO-GO

**Native player mechanics passed (Test L / Test L2):** bundled 15 s H.264+AAC clip played through
muxed `AVPlayerItem` and through `AVMutableComposition` (video-only + audio-only): `item status=ready`,
exclusive `.playback/.moviePlayback` session, `tcs=playing`, time advancing to 15.0 s, `ended`,
`result advanced=1`; the native surface sat behind the transparent watch web view, followed the live
player rect (`393x221@0,48`, updating during layout shifts), kept top-controls hit tests working, and
restored the web player on stop.

**Stream acquisition failed (no usable direct YouTube video stream):**
- Page's own successful player response is **SABR-only** for adaptive formats:
  `serverAbr=1` (host `*.googlevideo.com`), adaptive=33–75, H.264 video (1080p60…144p) and AAC
  audio all `direct 0`; only progressive muxed **itag 18** (360p) has a direct URL (`n=1`, `sig`,
  `lsig`, …).
- That itag 18 URL returns **HTTP 403** everywhere: native `URLSession` with page cookies (`cookie=1`)
  and plain, **and from inside the page's own JS context** (`fetch`, `credentials: include`,
  `probeMediaURL` → `ok=0 http=403 bytes=0 text/plain`). So headers/cookies are not the issue; the
  URL needs nsig/PoToken/context validation (and is only 360p).
- All **11 alternate InnerTube clients** failed (`WEB` using the page context, `MWEB`,
  `IOS_PRODUCER`, `ANDROID_VR`, `VISIONOS`, `ANDROID`, `IOS`, `WEB_EMBEDDED_PLAYER`, `TVHTML5`,
  `TVHTML5_SIMPLY_EMBEDDED_PLAYER`, `ANDROID_TESTSUITE`): `LOGIN_REQUIRED` bot check, HTTP 400/403
  or UNPLAYABLE — despite 42–43 relevant signed-in cookies and `pageLoggedIn=true`.
- Adaptive >360p would require SABR/UMP + PoToken (or MSE capture/remux) — the large, brittle
  "Enhanced Player" path rejected in `docs/RESEARCH.md`.

**Scope of this no-go (corrected 2026-12-25):** it covers **direct file URLs** only. HLS
(`streamingData.hlsManifestUrl`), the format AVPlayer is built for, was never tried. The client
requests also carried youtube.com cookies, web `Origin`/`Referer` and the page's visitor ID, even
for app clients; that may be why they met the bot check (not proven). See "HLS re-check" below.

**Decision:** native AVPlayer video from direct URLs is **no-go** for Onlyu; the web player stays the primary engine
(4K60, PiP, background, queue already work). The spike code is **dormant**: `native-video.js` is not
injected and the diagnostics section is hidden unless launched with `ONLYU_NATIVE_VIDEO_SPIKE=1`
(`NativeVideoSpikeFeature`); Phase 1/2 are not started.

### HLS re-check (2026-12-25, builds 63–64): played on the phone, dependability checks pending

From a Mac with no account or cookies: the `IOS_PRODUCER` client returned HLS for 7 of 8 videos
(six up to 1080p, one old video 240p only, the live stream refused); segments at start, middle and
end returned 200 with no token; AVPlayer on macOS showed the first frame in 1.75 s at 1080p60,
seeked to 400 s, with no stalls; the responses had no ad fields. `VISIONOS` was refused with the bot
check. Not tried: iPhone, cellular, lock, PiP, signed-in-only videos, or several days of use.

**Test H** (TESTING.md §38) sends one cookie-free `IOS_PRODUCER` request and plays the manifest.
No change to normal playback. At best this leads to an **optional** native mode with the web player
underneath as fallback, not a replacement: it tops out at 1080p60 H.264 (web: 4K60 VP9), records no
watch history, and relies on posing as another YouTube app.

- **Go:** ordinary videos start in under about 3 s at 720p or better on Wi-Fi and cellular, audio
  survives the lock, and two later days still work. Then plan the opt-in mode (watch history,
  captions, queue, fallback).
- **No-go:** bot checks or 403s on ordinary videos. Record it, keep the web player, and consider
  deleting the spike code.

**First device result (build 63): refused.** Test H ran correctly on the iPhone, but YouTube answered
"Sign in to confirm you're not a bot" three times. The same video and request returned a stream from
the Mac, in both Python and Swift. The log also showed the older native-audio feature sending 7
requests about 15 s earlier, each posing as a different YouTube app and carrying the login cookies;
all failed. That may have contributed to the refusal (not proven).

**Build 64** removes those requests (`native-audio.js` v0.2.10-spike). This does not try to get
around the bot check.

**Second device result (build 64): played.** YouTube answered OK, the first frame came 2.64 s after
the tap, the picture reached 720p within about 2 s of playback, with no stalls or dropped frames.

**Limits of that result:** one video, about 2 seconds of log, Wi-Fi only. Lock, cellular and later
days are untested. It was a different video from the refused one, so it does **not** show that the
removed requests caused the refusal.

**Direction:** the web player stays the default. Finish the phone checks (TESTING.md §38) over about
3 days, and build only if they pass.

- **Stop rule:** a bot check or 403 on an ordinary video means YouTube refuses it unpredictably.
  Record the no-go, keep the web player and remove the test code. No workarounds for the bot check.
- **If the checks pass:** an optional native mode, after its own detailed plan. Smallest version: a
  "Play in native player" button on the watch page (nothing requested until tapped); starts at the web
  player's time and returns there on any refusal or failure; Apple's player controls (PiP, AirPlay);
  lock-screen controls through `NowPlayingCenter` (`RemotePlaybackHandling`); reports the end to
  `QueueCoordinator`, and the next video opens in the web player. New file for the production player,
  taking over the tested request, layer and background code; delete the rest of the spike.
- **Not in the first version:** 4K, live, private and age-restricted videos (use web), captions and
  quality menus beyond what the stream provides, native autoplay for every video.
- **Built in build 77** (USERSCRIPTS.md §11, TESTING.md §51): watch history. Before that: Native playback isn't recorded in YouTube history or
  resume position beyond what the web player played before the switch.

**Built (build 65, 2026-12-25):** the smallest version above, as `App/NativePlayer.swift` and
`native-player.js`. The dependability checks were not recorded as done first, so they are part of
this build's phone test (TESTING.md §39). The stop rule stands. The Test H code is kept until this
version passes on the phone, then removed.

**First phone result (2026-12-25):** the native player, background play and lock screen background
play were reported as working great. The remaining §39 checks are open.

### Native 4K test (2026-12-26, builds 80 to 83): in the quality menu, reported good on the phone

The native player tops out at 1080p. The app sets no cap: the stream it is given has nothing higher.

| Checked 2026-12-26 with `n-r3ShtkYCw` (offers 2160p) | Result |
| --- | --- |
| `IOS_PRODUCER` HLS, from a Mac | H.264 only, up to 1920x1012 |
| `IOS`, no cookies, from a Mac | Direct 2160p VP9 and AV1 links; the first 64 KB returned 206, the middle 403 |
| `ANDROID_VR`, `WEB`, no cookies, from a Mac | Bot check; "page needs to be reloaded" |
| Synthetic VP9 up to 2160p60 as fMP4 HLS in AVPlayer, on a Mac | Plays, no dropped frames in 8 s each |

The 403 probably means a proof token is wanted (not proven); that isn't worked around. The page already gets 4K
VP9 in its own session, so the idea is: page data → native → fMP4 → HLS server inside the app → AVPlayer.
On iOS 26.2+ `VTRegisterSupplementalVideoDecoderIfAvailable` makes VP9 available to the app; AVPlayer takes it
as fMP4 HLS, not WebM.

- **Stage 1 (build 80):** Test V (can the phone play VP9 in AVPlayer) and Test C (can the page's data be copied
  fast enough), TESTING.md §54. Test builds only.
  Partial phone results (iPhone 14 Pro, iOS 27.4): 1440p60 for 18 s, 60 fps, nothing dropped, `hardware=1`; the web
  player got 2160p HDR at about 31 Mbps, 10.6 to 13.8 s ahead, and dropped 56 of 1899 frames. 2160p, copying, full
  screen, miniplayer, lock and heat were not reached. The user chose to go on as if both had passed.
- **Stage 2 (builds 81 and 82):** Test D, one video end to end, still behind the flag.
  - `NativeHighResPlayback` moves the page's paused player along ahead of native, so the page decodes no video.
    `HighResStream` + `WebMRemuxer` turn what it appends into fMP4 HLS, `LoopbackServer` serves it.
  - Audio is the page's Opus rather than the normal stream's, so there is one clock.
  - AVPlayer goes by the playlist's times, not those in the segments, so the real seek index is needed. The page
    downloads it but never appends it; `media-tap.js` reads it as it passes.
  - AVPlayer gives up on a server that is silent for 2 to 6 s, so a segment that isn't there yet is begun with empty boxes.
  - `CODECS` must say `Opus` (not `opus`). HDR needs `VIDEO-RANGE` and `FRAME-RATE`; untested, as a Mac without an
    HDR screen refuses it (`-11868`).
  - Back to the normal stream at the same place: on any error, when the page stops sending, when a quality is
    picked, and when the app leaves the screen.
  - Seen on a Mac, fed by the simulator's page: `n-r3ShtkYCw` at 3840x2026 for 43 s and a 4K60 video for 24 s, with
    sound, nothing dropped; far seeks took 3.3 and 4.6 s.
  - Build 81 on the phone: the 4K data was there in 2 s, then `-11848`. On iOS a player made before the VP9 decoder
    is registered never takes VP9, even in a new item; a Mac has no such limit. Build 82 registers it at launch. A
    synthetic 2160p30 stream with Opus then played on the phone in a player that had shown H.264, and after a seek.
  - Build 82 on the phone (iPhone 14 Pro, iOS 27.4): `n-r3ShtkYCw` at 3840x2026, 24 fps, for 32 s: nothing dropped,
    no stalls, 26 s or more ahead, nominal heat. 4K was in place 4 s after the start. Full screen and the miniplayer
    kept it; leaving the app went back to the normal stream at the same place in 0.42 s. The user saw no problems.
    Still open: seeks, 10 minutes, heat, 4K60, HDR.
  - Not there in 4K: captions, AirPlay, coming back to 4K after leaving the app.
- **Stage 3 (build 83):** 1440p and 2160p in the native quality menu, in normal builds; the Test C and D buttons are gone.
  - The user's rules: 2160p while watching, up to 1080p while locked is fine, no audible pause at any change, and the pick
    is remembered. Asking the page to load 2160p while locked was turned down: about 14 GB an hour, and it may sleep.
  - Built as ARCHITECTURE.md describes: play on from what is loaded, then a hidden switch between two players.
  - Mac: `scripts/tests/switch/run.sh` moves between two HLS streams, both ways, at 1x, 1.5x and 2x. Simulator: results in
    TESTING.md §55.
  - Phone: the user reported that everything looks good (2026-12-26). No log was reviewed, and which §55 rows were run was
    not recorded, so they stay open.
- **If a gate fails:** stop; the alternative is native controls over the web player's picture.

### Phase 1 — Native video player, opt-in (watch screen only) ⛔ not started (Phase 0 no-go; do not start)

**Goal:** a working native video layer over the existing watch page, behind an opt-in setting,
with automatic fallback to the current web player. Miniplayer, PiP, captions, quality picker and
YouTube-control translation are Phase 2 unless they fall out cheaply from Phase 0.

#### Tasks

- [ ] **P1.1 — Extract `StreamResolver.swift`**
  - Move the alternate-client request/format selection/probe logic out of
    `NativeAudioHandoff.swift`; keep `NativeAudioHandoff` calling it for audio.
  - Define `StreamCandidate`: videoId, kind (`muxed` / `adaptive`), video URL + audio URL, mime/codec,
    itag, bitrate, dimensions, headers/UA, title/channel/duration, source client.
  - Candidate ordering: muxed MP4 (highest useful bitrate) → adaptive H.264 + AAC (highest usable
    resolution ≤ 1080p) → lower H.264 fallback; skip WebM/VP9/AV1 for the native path.
  - Probe with Range GET as today; propagate HTTP status/error to diagnostics.
- [ ] **P1.2 — `NativeVideoPlayer.swift`**
  - Own one `AVPlayer` + `AVPlayerItem`, built from a muxed URL or an `AVMutableComposition` of
    video-only + audio-only assets (HTTP headers via `AVURLAsset` options).
  - Expose: prepare/cancel, play/pause, seek(to:toleranceBefore:after:), rate, currentTime, duration,
    status, error; observe `AVPlayerItem.status`, `timeControlStatus`, `failedToPlayToEndTime`,
    `didPlayToEndTime`, stall/buffer events; publish compact state to `BrowserController` /
    diagnostics.
  - Re-parent existing session/Now Playing logic from `NativeAudioHandoff` (or share a helper):
    exclusive `.playback/.moviePlayback` activation, metadata, remote play/pause/seek; restore
    mixable foreground session on stop/fallback.
  - URL expiry/403: re-resolve once for the same video id from current time; if that fails, fall back.
- [ ] **P1.3 — Native layer hosting in `BrowserController`**
  - Add a sibling native container below the watch web view in `BrowserRootView`, clipped to the
    player rect, with `AVPlayerLayer` (videoGravity `.resizeAspect`).
  - Coordinate layout: full-screen watch bounds, rotation, safe area, and (stub) miniplayer card
    frame hooks; use rect messages from JS to position inside the watch view.
  - Lifecycle: create on `openWatch`, tear down on `dismissWatch`, handle `playVideo` (queue) and
    SPA videoId changes, recreate on queue auto-advance. One player instance per watch session.
  - Feature flag: `UserDefaults` key (e.g. `nativeVideoPlayerEnabled`, default `false`) surfaced in
    the hidden diagnostics sheet (or a debug-only toggle) for on-device testing.
- [ ] **P1.4 — `native-video.js` (new injected module, top frame watch role)**
  - Capture the watch player response / `ytInitialPlayerResponse` metadata for the current video id
    (title, channel, duration) and notify native when the watch video changes.
  - Report the player rect and visibility (`getBoundingClientRect`, top/left/width/height, viewport,
    scale) on resize/orientation/DOM changes; report `playerUnavailable` if no `<video>`/player.
  - Native mode enter: set `window.__onlyuNativeVideo.active`, mark page CSS to hide web video pixels
    (opacity/visibility per proven Phase 0 approach), pause + mute the web `<video>`, hide YouTube's
    video touch surface or route it to native commands, and expose a small state shim
    (`window.__onlyuNativeVideo`: status, setWebVideoHidden, restore, fallbackToWeb(t)).
  - Never throw into YouTube's page; wrap fail-soft; idempotent guard; version + `scriptInstalled`.
  - Register in `ScriptLoader.modules` (top frame only, matching `native-audio.js`) and bump versions.
- [ ] **P1.5 — Fallback transaction**
  - On any native failure (no candidate, probe fail, AVPlayer error/stall timeout, unsupported codec,
    before-ready timeout): stop native, restore web video pixels, un-mute web `<video>`, seek to the
    native clock (if native had progressed) and resume if it was playing; log reason.
  - On web-side failure (page video id changes unexpectedly, player disposed): stop native and
    re-prepare or fallback.
  - Ensure `NativeAudioHandoff` / `background.js` stand down while native video owns playback and
    resume normally after fallback.
- [ ] **P1.6 — Queue and events**
  - Native `ended` drives `BrowserModel.handlePlayerEvent`/`QueueStore` auto-advance (same effect as
    `queue-bridge.js` `ended`); suppress duplicate web `ended` from the paused web video.
  - `playing`/`paused`/`videoChanged` state reported to the existing queue sync path.
- [ ] **P1.7 — Testing + docs**
  - Node harness `scripts/tests/native-video.test.mjs` (bridge message handling, active/fallback
    state machine, rect math, no-op on non-watch frames), wired into `scripts/test-scripts.sh`.
  - Add `TESTING.md` §9 manual checklist for Phase 1 (opt-in on/off, playback, seek, rotation,
    background/lock, queue next, forced failure fallback, audio handoff coexistence).
  - Update `docs/ARCHITECTURE.md` component map + `docs/USERSCRIPTS.md` native-video spec.

#### Phase 1 exit criteria

- With the flag on, opening a common VOD plays video + audio natively in the watch screen, YouTube
  UI remains visible around/over it, seeking/pause/play work, lock/background keeps playing, and
  queue auto-advance moves to the next video.
- Forcing any failure (no direct URL, blocked probe, unsupported video, live stream) returns to the
  web player at the right position with no silence or double audio.
- With the flag off, behavior is byte-for-byte the current app (audio handoff + web player).
- Diagnostics logs resolver candidates/selection, player state transitions and fallback reason.

---

### Phase 2 — Parity, polish, and default decision ⛔ not started (Phase 0 no-go)

**Goal:** make native playback a real replacement for the web player's experience in the hybrid
watch screen, then decide whether it becomes the default.

#### Tasks

- [ ] **P2.1 — Control translation (YouTube watch UI still owns controls)**
  - Translate YouTube's play/pause, tap-to-toggle, scrub bar seeks, double-tap skip, speed and
    end-screen/next interactions to native player commands (JS interception + bridge), or suppress
    YouTube's video-surface controls and expose equivalent native controls in the existing
    top-controls layer. Prefer keeping YouTube's controls where reliable; document which path wins.
  - Keep existing top-controls portal (chevron, CC, settings, autoplay, PiP) functional in native mode:
    each button calls the native equivalent while the web video stays hidden/muted.
  - Autoplay toggle maps to native queue/auto-advance behavior.
- [ ] **P2.2 — Miniplayer (Stage 2 dual-webview) in native mode**
  - When the watch web view shrinks to `miniplayerCardFrame()`, clip/move the native player view to
    the same card frame and corner radius; card controls (pause/play/close/tap-expand) drive the
    native player; expanding restores full-screen frame without interrupting playback.
  - Confirm no flash of web video pixels during the animation; fall back to web player if the
    native layer cannot track the card.
- [ ] **P2.3 — PiP, fullscreen, AirPlay, background and lock screen**
  - Native PiP via `AVPictureInPictureController` with `AVPlayerLayer` (or `AVPlayerViewController`
    where appropriate), fullscreen/rotation, AirPlay route picker/system route.
  - Background audio with `PlaybackAudioSession`; Now Playing metadata/artwork (thumbnail URL or
    fetched image) + remote play/pause/toggle/scrub; test lock, app switch, Control Center, Siri/call
    interruption, headphone route change — reuse the existing `NativeAudioHandoff` machinery.
- [ ] **P2.4 — Captions, quality, speed, live**
  - Captions: reuse YouTube's DOM captions overlay if it still renders over the hidden video; if not,
    fetch timedtext/caption tracks for the current video and render a native subtitle overlay or
    configure `AVPlayerItem` legible media selection; CC button in top-controls drives it.
  - Quality: native resolution ladder from available H.264/AAC formats (≤1080p cap, documented);
    changing quality rebuilds the item/composition at currentTime with minimal pause; if the user
    requests >1080p (VP9/AV1) either hand back to the web player at the current clock or keep the
    web player for those videos, with a clear fallback.
  - Speed: `AVPlayer.rate` from YouTube's speed menu.
  - Live streams / DVR: detect `isLive` / HLS manifest; either support `AVPlayer` HLS directly or
    always use web fallback (documented).
- [ ] **P2.5 — Robustness and performance**
  - Re-resolve expiring URLs on 403/timeouts; handle seek while backgrounded/PiP; retry stalls;
    cap double-decoding (ensure web `<video>` is not decoding while native plays); memory/thermal
    checks on 1080p 60fps and long sessions.
  - Keep all fallback paths deterministic and logged. Maintain a small allow/deny rule set only if
    device data shows specific recurring failure classes (e.g. members-only, age-restricted).
- [ ] **P2.6 — Default decision + docs/tests**
  - Run the `TESTING.md` §9 full matrix on device across a curated video set (normal, 60fps, Shorts,
    music, live, members/age-restricted, playlist, queue).
  - If pass rate/quality/battery are acceptable: enable native video by default with a user setting
    to switch back to the web player; otherwise keep opt-in and record why in `docs/PLAN.md`.
  - Update `README.md` status table, `docs/ARCHITECTURE.md`, `docs/USERSCRIPTS.md`, `docs/TESTING.md`,
    and the "Why not the alternatives" / D4 notes in `docs/PLAN.md`.

#### Phase 2 exit criteria

- Native mode matches the web player on: play/pause, scrub/seek, rotation/fullscreen, background +
  lock screen, Now Playing controls, PiP/AirPlay, miniplayer shrink/expand, queue auto-advance,
  captions, speed, and quality up to the documented cap.
- Fallback to the web player is seamless for every known failure class (no audible overlap, position
  preserved, UI restored).
- Default-on decision is backed by an on-device test pass and documented in `docs/PLAN.md`.

---

### 6. Files and change map

| File | Phase | Change |
| --- | --- | --- |
| `Onlyu/App/NativeAudioHandoff.swift` | 0, 1 | Source of client/format logic to extract; later add stand-down while native video active |
| `Onlyu/App/StreamResolver.swift` (new) | 1 | Shared InnerTube client loop, format extraction (audio + video), probing, candidate ordering |
| `Onlyu/App/NativeVideoPlayer.swift` (new) | 0/1 | AVPlayer/composition controller, state/error/end events, Now Playing/session ownership |
| `Onlyu/Features/NativeVideoView.swift` (new) | 1 | Host view / AVPlayerLayer, native controls if needed, PiP controller |
| `Onlyu/Web/BrowserController.swift` | 1, 2 | Sibling native layer below watch view, layout rects, lifecycle, fallback, feature flag, miniplayer frame |
| `Onlyu/Web/WebViewConfigurationBuilder.swift` | 1 | Any needed page bootstrap flag/transparency-compatible config |
| `Onlyu/Web/ScriptLoader.swift` | 1 | Register `native-video.js` module (top frame, watch role) |
| `Onlyu/Scripts/native-video.js` (new) | 1, 2 | Rect/player state, native-mode CSS, control translation, fallback coordination |
| `Onlyu/Scripts/native-audio.js` | 1 | Respect native-video active flag (stand down handoff) |
| `Onlyu/Scripts/fullscreen.js`, `miniplayer.js` | 2 | Route CC/settings/autoplay/PiP/chevron/card controls to native player when active |
| `Onlyu/App/BrowserModel.swift`, `Onlyu/Features/DiagnosticsView.swift` | 1 | Flag/toggle, player event wiring, diagnostics logging |
| `scripts/tests/native-video.test.mjs` | 1, 2 | JS state-machine harness |
| `docs/PLAN.md`, `docs/ARCHITECTURE.md`, `docs/USERSCRIPTS.md`, `docs/TESTING.md`, `README.md` | 0–2 | Specs, results, checklist, status |

---

### 7. Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| SABR/PoToken: many videos expose no direct URL | Native path unavailable | Multi-client fallback + deterministic web fallback; track success rate; do not make native default unless rate is high |
| `signatureCipher` / nsig required or `n=` throttles throughput | Slow/stuttering 1080p | Phase 0 measures real throughput; if needed, add nsig solve or prefer clients without cipher/n; otherwise cap quality/fallback |
| H.264 only up to ~1080p; VP9/AV1 not reliable in AVPlayer | Quality regression vs web 2K/4K | Keep native cap documented; per-video web fallback when higher quality selected/available; consider VP9 support only if device testing proves it |
| `AVMutableComposition` with remote fMP4 assets is fragile or seeks slowly | Broken playback/seeking | Spike muxed-first, composition second; fallback design is local HLS/fMP4 playlist/byte-range proxy; keep muxed path as safe mode |
| Server-stitched ads or ad behavior differs from web pruning | Ads in native streams | Direct client streams generally omit client-side ad breaks; detect `serverStitchedAd`/ad markers and fall back to web if observed; document limitation |
| YouTube page changes break JS hooks (transparent rect, controls, player API) | Native layer misaligned or controls dead | Keep JS small/versioned/fail-soft; always restore web player on script error; Phase 0/2 device tests; browser-style fallback |
| Transparency/compositing doesn't work as assumed in WKWebView | Overlay approach blocked | Phase 0 proves it first; fallback to native layer above with native controls or touch pass-through; if neither works, stop before Phase 1 |
| Audio handoff and native video fight over session/Now Playing | Double audio/no controls | Single owner state machine; native-video-active flag makes audio handoff stand down; exclusive session owned by the active player |
| Expiring stream URLs (403 after hours) | Playback dies mid-session | Re-resolve on 403/error for same video at currentTime, one retry, then web fallback |
| Battery/thermal from decoding | Worse than web player | Ensure web `<video>` is paused/hidden without decoding; measure on device; keep web player option |
| Live streams, members/age-restricted videos | Unsupported | Detect and route to web player (or HLS for live only if Phase 2 proves it) |

---

### 8. Entry / exit summary

- **Phase 0** = prove stream + player + overlay on device; go/no-go report first → **NO-GO (2026-12-21)**: mechanics passed, stream acquisition blocked (SABR-only adaptive + 403 on the only direct muxed URL + 11/11 alt clients rejected). Spike code left dormant behind `ONLYU_NATIVE_VIDEO_SPIKE=1`.
- **Phase 1 / Phase 2** = not started; do not begin unless direct-stream extraction becomes viable again.
- Default behavior is the current web player.

### YouTube-style native player

Replaces Apple's controller with Onlyu's own, to look and behave like the YouTube app. One build per
stage, each checked on the phone before the next.

| Stage | Build | Content | State |
| --- | --- | --- | --- |
| 1 | 66 | Own controls, gestures, sheets, chapters, previews, captions, PiP, basic full screen | Built; reported as looking great on the phone; §40 rows open |
| 2 | 67 | Full screen with title and action row, pinch to zoom in landscape | Built; reported as looking good on the phone; §41 rows open |
| 3 | 68 | Native for every video (web as fallback), native miniplayer, next video in the same player | Built; reported as working great on the phone; §42 rows open |
| 4 | 69 | Auto-generated captions, only if a test shows the text can be obtained | Built (the test passed: the page loads the text while paused); phone checks pending (§43) |

Since build 68 the native player is the default, which replaces "web player is the default" and
"nothing is requested until tapped" (the HLS re-check section above records the earlier direction).
Since build 74 every video tries native first, and when it doesn't work the web player takes over by
itself with a message (TESTING.md §48). This replaces build 71's alert. Limits: one request per opened
video, plus one for each tap on the native button; after a bot check or 403 the next video still tries
once, and there is no workaround. TESTING.md §38's dependability checks were never finished.

## 5. Risks

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| YouTube renames ad fields / changes enforcement | High, recurring | Ads return or playback blocked | Keep key tables at top of `adblock.js`; diagnostics makes staleness obvious; ship fixes quickly |
| Server-stitched ads (SSAI/SSAP) grow | Medium | Some ads cannot be removed | Accept; log when detected; no client workaround attempted |
| YouTube changes PiP/background behaviour | Medium | PiP or background breaks | Scripts isolated; diagnostics counters; fall back to system fullscreen player |
| Google refuses or challenges web-view sign-in | Low–Medium | Cannot sign in | Default UA, persistent store, popup handling; retry guidance; app still works signed out |
| Free-team provisioning expires after 7 days | Certain | App stops launching | `scripts/run-device.sh` re-sign; calendar reminder; optional paid account or on-device re-sign later |
| Ad block breaks page structure | Medium | Blank feed / broken watch page | Narrow selector lists; delete-and-retry with `ui-cleanup.js` disabled; fail-soft IIFEs |
| Debugging blind without Web Inspector | Medium | Slow fixes | Enable Web Inspector on iPhone; `os_log` bridge logging |

**Terms-of-service note:** blocking YouTube ads and background playback violate YouTube's Terms of Service. For a personal, undeveloped app the practical risk is limited to YouTube breaking the techniques or challenging sign-in; there is no account-ban pattern in the evidence reviewed. No YouTube trademarks or branding are used in the app.

## 6. Definition of done for v1

All sections of [TESTING.md](TESTING.md) pass on the physical iPhone in one continuous session: signed in, ad-free across the test set, 10+ minutes of locked-screen playback, PiP from fullscreen, queue of three videos auto-advancing and surviving relaunch, and no bounces out of the app.

## 7. Maintenance routine

What has been learned so far is in [LESSONS.md](LESSONS.md).

- Once a week when re-signing the app (free team), open it over cellular and Wi-Fi and run the short smoke test from `TESTING.md` (ads on one long video with midrolls, background 5 minutes, PiP, queue advance).
- When something breaks: open diagnostics, note which module is stale, use Web Inspector to inspect `ytInitialPlayerResponse` / DOM, update the key/selector table in the affected script, bump its version, rebuild.
- Never bundle two unrelated script fixes in one change without noting which YouTube change prompted them; keep a short breakage log at the bottom of this file.

### Breakage log

| Date | Symptom | Cause | Fix |
| --- | --- | --- | --- |
| 2026-12-20 | After v0.7.0 no quality above 1080p anywhere | The hardware-decode policy required hardware for VP9 and `codec-guard.js` hid VP9. On iOS 26.2+ WebKit already hardware-decodes VP9 (public `VTRegisterSupplementalVideoDecoderIfAvailable` called in the GPU process; `mediaCapabilities` reports 2160p60 VP9 `powerEfficient`). The old app-process `VTIsHardwareDecodeSupported` check was misleading | v0.8.0: `hardwareOnlyCodecs` = `av01/av1` only; `codec-guard.js` v0.2.0 stops hiding VP9/AV1 and only gates software 10-bit VP9. 2K/4K confirmed smooth on the iPhone 14 Pro |

## No inline thumbnail previews (build 72, 2026-12-25)

Thumbnail previews are run by YouTube's web player inside the feed, so they stream video and report playback even though the app means to block them. The old block missed them because the preview now mounts its own `#movie_player`.

- `adblock.js` v0.2.2 removes `inlinePlaybackEndpoint` and `inlinePlayerData` from YouTube's data (USERSCRIPTS §1.8).
- `ui-cleanup.js` v0.6.4 refuses video inside `ytm-video-preview` and `#video-preview-portal` as a backup.
- Left alone: the still frames shown while dragging the native progress bar. No new setting.
- Phone checks: TESTING §46.
- Result (2026-12-25): installed on the phone and reported as looking great. Which checks were run was not reported.

## Logging for bot blocks (build 73, 2026-12-25)

The phone gets bot checks that the simulator doesn't. The logs showed that a block happened but not what it depended on, so each native request now records the network, address type, connection and recent request count (ARCHITECTURE, "Native request log"). No change to requests, retries or player choice, and no bot-check workaround. Phone checks: TESTING §47.

Result (2026-12-25): installed on the phone. The logs showed three blocks over IPv6, on home Wi-Fi and cellular, and one success over IPv4 through a VPN, so the address YouTube sees matters, probably together with native's unproven identity. Not proven: whether it is IPv6 itself or those addresses; the VPN test used a different video. The web player loaded formats for the blocked video at the same moment.

## Native first, then web with a notice (build 74)

The check is not worked around (project rule), so a block should not get in the way.

- Every video tries native first, also right after a block.
- When native doesn't work, for any reason, the web player takes over by itself and a message says so (ARCHITECTURE, "Native player"). Off screen it waits, and is paused on return, so a queue on a locked phone stops at such a video.
- `native-audio.js` v0.2.11 logs whether the page has its own stream (`hls=0/1`). If ordinary videos show `hls=1`, using that stream gets its own plan.
- Phone checks: TESTING §48.

Result (2026-12-25): installed on the phone and reported as working great. Which checks were run was not reported. Two Diagnostics logs, reviewed afterwards, showed:

- A real block on Wi-Fi with the VPN off (IPv6): the web player took over within about a second and started playing.
- The same video had played natively with the VPN on (IPv4), so the video is not the cause. IPv6 itself against those addresses is still not separated.
- `hls=0` on the watch page while the native request got a stream (one video sampled), so there is no case yet for a plan to use the page's stream.

## Splitting `BrowserController` (2026-12-26)

`BrowserController.swift` had grown to 2,665 lines and held seven unrelated jobs. It is now 1,552: Home loading, prewarm, the
miniplayer card, the skeletons, the status bar blur and the playback tests have their own files (ARCHITECTURE.md §9). Four flags
about the watch page became one value, `WatchPage`. `NativeStreamRequest` and `NativeStreamAnswer` came out of `NativePlayer`;
the request is unchanged.

Three small changes in behavior: only youtube.com and its subdomains count as YouTube; two system log lines no longer hold a
popup's address or a raw page message; and a watch page reloaded after iOS killed it while loading is listened to again.

Not done:

- [x] Find out why the prewarm times out in the simulator: YouTube's router event has another name (TESTING.md §57)
- [ ] Check whether other scripts miss the `yt-navigate-finish` / `yt-page-data-updated` events m.youtube.com doesn't fire
- [ ] Split `NativePlayer.swift` further (2,051 lines): stream switching and captions share live playback state, so it needs
  phone checks
- [ ] Swift 6 language mode, as a change of its own
- [ ] Review `fullscreen.js` and `miniplayer.js`, each over 2,000 lines

## Less buffering (2026-12-27)

The user sees more buffering in mid-playback than in the YouTube app, also on Wi-Fi, and isn't sure at which quality. Research and
measurements: RESEARCH.md §9.

- [x] **Stage 1 (build 86):** a record of every wait, 1440p/2160p gives way before it runs dry, 60 s ahead for the normal stream on
  Wi-Fi (ARCHITECTURE.md, "Buffering"; TESTING.md §59)
- [ ] Read a day or two of the phone's "Native waits" before going on. Stalls on `page`: tune the limits. On `hls` with
  observed below needed: slow network or YouTube. On `hls` with plenty observed: late segments, or the player
- [ ] **Stage 2:** a picked quality shows within seconds although 60 s are loaded, through `SeamlessSwitch`
- [ ] **Stage 3:** the next video is prepared 30 s before the end, on Wi-Fi only (the user's choice). One request per video still
- [ ] Not planned yet: native giving up at the start when YouTube's server is late with the first segment
