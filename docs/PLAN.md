# Onlyu — Implementation Plan

Status: **Phases 0–2 done on device** (Phase 1 v0.2.0; Phase 2 v0.3.1 ad blocking, header fix, confirmed working by the user). **Phase 3 implemented (v0.4.0; v0.4.1–v0.4.3 fixes after device tests)** — header "Open App" pill hidden (v0.4.1, confirmed fixed). Background auto-resume: v0.4.2 logs showed the lock sequence on device — the system pause event fires ~41 ms BEFORE `willResignActive` reaches JS, and a stale cycle opened earlier by a swallowed `blur` had already expired, so `leaveForeground()` opened a fresh cycle and snapshotted "not playing" (the 150 ms tolerance only ran in the other branch). v0.4.3 (`background.js` v0.4.1): `leaveForeground()` always opens a fresh cycle at `willResignActive`, with a 1 s pre-pause tolerance (a pause up to 1 s before leaving counts as the system transition pause). Harnesses green, v0.4.3 (8) fixed auto-resume (user-confirmed); v0.4.4 (9) fixes pause-on-return auto-resuming. Verification pending. Next: verify Phase 3 on device, then Phase 4. **v0.7.0 (build 21): high-resolution playback stutter fix** — native hardware-decode requirement for VP9/AV1 plus `codec-guard.js` fallback, and injected-script hot-path throttling; harnesses green, installed on the iPhone, device verification pending. **v0.8.0 (build 22): >1080p restored and confirmed smooth on device** — the v0.7.0 VP9 requirement was reverted (WebKit hardware-decodes VP9 on iOS since iOS 26.2's public supplemental-decoder opt-in), `codec-guard.js` v0.2.0 only keeps software 10-bit VP9 out, and AV1 stays hardware-only. See "Playback smoothness & scripting overhead" below and ARCHITECTURE §3.
Last updated: 2026-12-20 (v0.9.9 Stage 2 dual-webview miniplayer confirmed on device; `fullscreen.js` v0.2.7 playback-controls auto-hide accepted by the user; `miniplayer.js` v0.7.0 YouTube-app-style card — video + two big translucent pause/close circles only, all watch chrome hidden, 18pt opaque rounded card — and v0.7.1 play/pause glyph fix (tracked card video/player, state-derived glyph, document-capture media listeners) both **confirmed working on device** by the user).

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
| Native feel | YouTube's own UI, forced dark theme, black launch background, swipe back/forward gestures, no app-specific UI except a queue sheet, sleep timer and diagnostics |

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
| D5 | Queue, sleep timer, settings and diagnostics are native Swift | Small state machines; not worth doing in the page |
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
- [x] **v0.4.10 fix** (`BackgroundPlaybackKeeper.swift`): on a fast swipe the log showed `resume#1: play() resolved; paused=false` and `resumed playback after backgrounding`, yet audio was silent and the app-return pause arrived 4.1 s later (device log 15:35:54–15:35:58). Cause: since v0.4.7 the background task was ended when the 1 s resume loop finished (~1.2 s after backgrounding), so iOS suspended the app before WebKit's background audio was established — JS never observed a pause (`paused=false`) because the process was frozen. The 1 s resume window is now decoupled from the background task: the task is held until the app returns to the foreground (or a 28 s safety limit / system expiration), giving background audio time to take over; after that the `audio` background mode keeps the app alive. The audio session is also re-activated immediately before the first resume call. Dynamic Island pause/return behaviour is unchanged
- [x] **v0.4.4 fix** (`background.js` v0.4.2): after returning to the app, a swallowed foreground `blur`/`visibilitychange` opened a new cycle, so pressing pause re-triggered the transition pause net and auto-resumed for 8 s (device log 15:08:25–15:08:35). Swallowed lifecycle events now only call `stopImmediatePropagation()`; only `leaveForeground()` (native `willResignActive`) opens a cycle and only `enterForeground()` (native `didBecomeActive`) closes it. Harness covers a foreground pause after swallowed events
- [x] Installed and launched on Kayla's iPhone (v0.4.0, build 5; v0.4.1, build 6; v0.4.2, build 7; v0.4.3, build 8; v0.4.4, build 9; v0.4.5, build 10; v0.4.6, build 11; v0.4.7, build 12; v0.4.8, build 13; v0.4.9, build 14; v0.4.10, build 15; v0.5.0, build 16; v0.5.1, build 17; v0.5.2, build 18; v0.5.3, build 19)

Device verification still required:

- [ ] `TESTING.md` §3.1–3.8: 10+ minutes of locked-screen playback, app switching, Control Center / lock-screen play & pause, manual pause respected, Siri/call interruption resume, foreground return state, cellular, headphone route change
- [x] Lock and app-switch keep audio playing without tapping play (v0.4.3, confirmed by user)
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

### Phase 5 — Queue & sleep timer 🟡 (queue core in v0.6.0, build 20; sleep timer pending)

- [x] `QueueStore` (JSON at `Application Support/Onlyu/queue.json`; add/remove/reorder/clear; `advanceAfterEnded(videoId:)`; repeat/shuffle; seeds the playing video as current item)
- [x] `queue-bridge.js` v0.2.0: top-frame-only, Shorts ignored; injects "Play next in queue" / "Play last in queue" as the first two rows of YouTube's three-dot video menu (new `yt-list-view-model` + old `.bottom-sheet-media-menu-item` + watch action-bar `toggleable-list-item-view-model` styles), relaxes the sheet wrapper `max-height` to `none` so it grows without clipping, closes the sheet via the scrim; main-player event tracking (`playing`/`paused`/`ended`/`ratechange`/`timeupdate`/`videoChanged`, throttle 5 s), hash-ignoring SPA navigation tracking, `window.__onlyuQueue.playVideoById/pause/play/seekTo/setRate/getState/sweep`; hover-preview players ignored via the `sticky-player` container check. Live-verified against m.youtube.com (Edge + CDP): both menu styles, sheet expansion, click→scrim close, SPA navigation via synthetic watch anchor, transport controls
- [x] `BridgeMessage`: `.queue(QueueCommand)` with `QueueVideoInfo { videoId, title, channel, duration, thumbnailURL }`; `BrowserController` routes `.queue` → `onQueueAdd`, `.player` → `onPlayerEvent`, and exposes `playVideo(id:)`, `pausePlayback()`, `resumePlayback()`, `seekPlayback(to:)`, `setPlaybackRate(_:)`; `DiagnosticsStore` logs queue commands
- [x] Native queue sheet (`Features/QueueView.swift`): dark large sheet with drag handle, `Queue • n/total` + X, repeat/shuffle + ⋮ "Clear queue"; rows with ≡ drag-reorder, 16:9 thumbnail + duration badge (gold ring + waveform badge on the current row), 2-line title, channel, trailing ⋮ ("Play now"/"Replay", "Remove from queue"); tap a row plays it. Compact `QueuePillView` (`Queue • n/total`, bottom padding 66) appears above YouTube's tab bar while the queue is non-empty and the sheet is closed
- [x] "Add to queue" entry points: YouTube Premium's own labels in the three-dot menu on home lockups, search rows, related videos and the watch action bar ("Play next in queue" / "Play last in queue"); Shorts skipped by design
- [x] Auto-advance on `ended` when the ended video is the queue's current item; never fights YouTube's playlist/autoplay when the native queue is empty or the user wandered to unrelated videos; queue clears when exhausted
- [x] Persist queue (items, order, current item, repeat, shuffle) across launches
- [x] Node harness `scripts/tests/queue-bridge.test.mjs` (fake DOM; menu context/metadata extraction, new + old + action-bar injection, `max-height: none`, marker/TTL/non-video sheet rejection, click → `queue` message + scrim close, preview-player isolation, events, playback + navigation API, passive sub-frames/hosts), added to `scripts/test-scripts.sh`
- [ ] `SleepTimer`: 5/10/15/30/45/60 min and "end of video"; pauses via page JS; cancel from queue/settings sheet — **not yet implemented (next Phase 5 step)**
- [ ] Confirm the queue flow on device (`TESTING.md` §5 rows 5.1–5.13)

**Exit criteria:** `TESTING.md` §5 passes (rows 5.14–5.16 included once the sleep timer lands).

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

**Stage 2 was built after Phase A failed (v0.9.9, build 32) and confirmed on device:** the watch
web view keeps the watch page mounted; minimizing/expanding is a Swift frame animation, not a
navigation. This was originally listed as the Phase B fallback — it is now the implementation.

### Phase 6 — Hardening, diagnostics & polish

- [ ] Diagnostics sheet: app/build, script versions installed, content-rule compile status + rule count, prune/dismiss counters, SSAI seen, current URL, video present, last log lines, "Reload page", "Copy diagnostics"
- [ ] `os_log` category per subsystem (`web`, `bridge`, `ads`, `bg`, `pip`, `queue`) so Console.app / `devicectl` logs are usable without a debugger
- [ ] Selector/key cleanup pass using Web Inspector on the device; remove dead selectors; keep tables at the top of each script
- [ ] Performance pass: launch time, scroll smoothness, memory after 20 minutes of playback, battery drain in background audio
- [ ] Rotation, Dynamic Island/notch layout, and status-bar/background colour checks
- [ ] Decide "Hide Shorts" default and expose it in a small settings section (queue sheet); any other toggles from `ui-cleanup.js`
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

All sections of [TESTING.md](TESTING.md) pass on the physical iPhone in one continuous session: signed in, ad-free across the test set, 10+ minutes of locked-screen playback, PiP from fullscreen, queue of three videos auto-advancing and surviving relaunch, sleep timer firing, and no bounces out of the app.

## 7. Maintenance routine

- Once a week when re-signing the app (free team), open it over cellular and Wi-Fi and run the short smoke test from `TESTING.md` (ads on one long video with midrolls, background 5 minutes, PiP, queue advance).
- When something breaks: open diagnostics, note which module is stale, use Web Inspector to inspect `ytInitialPlayerResponse` / DOM, update the key/selector table in the affected script, bump its version, rebuild.
- Never bundle two unrelated script fixes in one change without noting which YouTube change prompted them; keep a short breakage log at the bottom of this file.

### Breakage log

| Date | Symptom | Cause | Fix |
| --- | --- | --- | --- |
| 2026-12-20 | After v0.7.0 no quality above 1080p anywhere | The hardware-decode policy required hardware for VP9 and `codec-guard.js` hid VP9. On iOS 26.2+ WebKit already hardware-decodes VP9 (public `VTRegisterSupplementalVideoDecoderIfAvailable` called in the GPU process; `mediaCapabilities` reports 2160p60 VP9 `powerEfficient`). The old app-process `VTIsHardwareDecodeSupported` check was misleading | v0.8.0: `hardwareOnlyCodecs` = `av01/av1` only; `codec-guard.js` v0.2.0 stops hiding VP9/AV1 and only gates software 10-bit VP9. 2K/4K confirmed smooth on the iPhone 14 Pro |
