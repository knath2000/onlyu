# Architecture

Onlyu is a **web-native wrapper**: YouTube's mobile website is the entire product UI, and Swift provides the handful of capabilities the web cannot do on its own (background audio, system fullscreen/PiP, a persistent queue, diagnostics).

## 1. Component overview

```
┌───────────────────────────────── SwiftUI app ─────────────────────────────────┐
│ OnlyuApp                                                                      │
│  ├─ PlaybackAudioSession.configure()          AVAudioSession .playback         │
│  └─ ContentView ─ WebViewContainer ─ BrowserController                       │
│                                                                               │
│ BrowserController  (NSObject, @MainActor)                                     │
│  ├─ owns browse + watch WKWebViews (Stage 2 shell, rootView container)         │
│  │   ├─ browse webView: m.youtube.com browsing; watch-router openWatch taps   │
│  │   └─ watchWebView: /watch?v=<id>, full-screen or animated to card frame    │
│  ├─ WKNavigationDelegate   keep http(s)/about/blob/data in-app, cancel others  │
│  ├─ WKUIDelegate           window.open / target=_blank → load in same web view │
│  ├─ WKScriptMessageHandler bridge name: "onlyu"  (via WeakScriptMessageHandler)│
│  ├─ ContentRuleStore       compiles/loads adblock-rules.json → WKContentRuleList│
│  ├─ ScriptLoader           bundles Scripts/*.js into WKUserScripts             │
│                                                                               │
│ WKWebView  ──loads──►  https://m.youtube.com/                                  │
│   configuration:                                                               │
│     websiteDataStore = .default()                                              │
│     allowsInlineMediaPlayback = true                                           │
│     mediaTypesRequiringUserActionForPlayback = []                              │
│     allowsPictureInPictureMediaPlayback = true                                 │
│     preferences.isElementFullscreenEnabled = true                              │
│     _mediaContentTypesRequiringHardwareSupport = hvc1/hev1/av01/av1               │
│     _allowMediaContentTypesRequiringHardwareSupportAsFallback = false          │
│     default Safari-like user agent (no applicationNameForUserAgent)            │
│                                                                               │
│ Injected (page world, all frames)                                              │
│   documentStart: page-idle.js → codec-guard.js → adblock.js → background.js → watch-audio-gate.js → native-audio.js → fullscreen.js │
│   documentEnd:   ui-cleanup.js → top-bar.js → queue-bridge.js → watch-lifecycle.js → miniplayer.js → watch-router.js → tab-bar.js │
│                                                                               │
│ Native services (added in later phases)                                        │
│   QueueStore · Diagnostics                                                    │
└───────────────────────────────────────────────────────────────────────────────┘
```

## 2. Why each piece is where it is

| Concern | Owner | Why |
| --- | --- | --- |
| Feeds, search, watch page, comments, playlists, Shorts, account UI | YouTube web client | Zero UI work; always current; sign-in and personalisation come for free |
| Streaming (SABR, PoToken, formats) | YouTube web player | Has the tokens and the player JS; a third-party player cannot keep up |
| Ad-free playback | `adblock.js` + `adblock-rules.json` | Must prune the player response before YouTube's player reads it; network rules and CSS are supporting layers |
| Smooth high-resolution playback | `WebViewConfigurationBuilder` AV1 hardware-decode policy + `codec-guard.js` | 1440p/2160p are served as VP9 or AV1. WebKit on iOS only accepts VP9 when its hardware decoder is registered, and reports 4K60 VP9 as `powerEfficient` on the iPhone 14 Pro, so VP9 is left alone and 2K/4K VP9 is hardware-decoded. AV1 is hardware-decoded only from A17 Pro on and is required to stay hardware-only |
| Background audio | `PlaybackAudioSession` + `background.js` + `BrowserController` lifecycle | WebKit needs the `.playback` session and `audio` background mode; the page needs to believe it is visible |
| Fullscreen, PiP, AirPlay, lock-screen player controls | iOS system fullscreen player, reached through `video.webkitEnterFullscreen()` from `fullscreen.js` | Avoids owning an `AVPlayer`/stream extractor; the system player already supports PiP and background |
| Queue | `QueueStore` (Swift) + `queue-bridge.js` | Not a YouTube web feature in the form we need; small native state advanced by page events |
| Keep-in-app navigation | `WKNavigationDelegate` / `WKUIDelegate` | Prevent bounces to the native YouTube app and `youtube://` links; route browse `/watch` hard navigations/popups to the watch web view |
| Miniplayer / home preserved | Two web views + Swift frame animation (`BrowserController`) + `watch-router.js` | Browse home is never navigated or reloaded; the watch web view owns the player and shrinks/grows in place over it (Stage 2, v0.9.9 — single-webview navigation destroys the watch player) |
| Fast watch opens + synchronized reveal | Retained watch web view, `watch-lifecycle.js`, native `WatchLoadingCoverView` (`Web/LoadingCovers.swift`) | First open hard-loads `/watch`; dismissed watch views stay warm behind browse and later opens use YouTube's SPA router (no second cold boot). A cover with the tapped thumbnail hides intermediate paint until the lifecycle probe reports primary UI + playback ready, then fades out. The view is released on memory warnings |

## 3. Web view configuration (fixed decisions)

These settings live in `Onlyu/Web/WebViewConfigurationBuilder.swift`. Do not change them casually; each one has a reason.

| Setting | Value | Reason |
| --- | --- | --- |
| `websiteDataStore` | `.default()` | Persistent Google login, history, preferences across launches |
| `allowsInlineMediaPlayback` | `true` | Inline `<video>` instead of auto-fullscreen |
| `mediaTypesRequiringUserActionForPlayback` | `[]` | Allows script-driven `play()` for autoplay and background resume without a user gesture |
| `allowsPictureInPictureMediaPlayback` | `true` | Required for PiP to be offered |
| `preferences.isElementFullscreenEnabled` | `true` | Lets the Fullscreen API path work where WebKit supports it |
| `_mediaContentTypesRequiringHardwareSupport` (private) | default list plus `video/mp4;codecs=av01`, `av1` | **AV1 stays hardware-only.** AV1 has a hardware decoder only from A17 Pro on; forcing hardware decode keeps YouTube from ever picking a software AV1 stream. VP9 is deliberately absent since v0.8.0: WebKit on iOS only accepts VP9 when its hardware decoder is registered, so the policy is unnecessary and made YouTube drop VP9. WebKit parses the FourCC before the first `.`, so `av01` covers `av01.0.12M.08` |
| `_allowMediaContentTypesRequiringHardwareSupportAsFallback` (private) | `false` | Also applies the requirement to direct `<video src>` / `blob:` loads instead of only `MediaSource.isTypeSupported` probes |
| User agent | left at default | Google blocks sign-in from web views that advertise themselves as embedded apps; do **not** set `applicationNameForUserAgent` |
| `allowsBackForwardNavigationGestures` | `true` | Native-feeling swipe back/forward |
| Custom `WKURLSchemeHandler` | none | WKWebView cannot intercept `https`; ad blocking happens in JS + content rules instead |
| Injected JS content world | page world (default) | Hooks must patch the page's own `fetch`, `JSON`, and `ytInitialPlayerResponse` |

**Layout / safe areas (v0.3.1).** `ContentView` lays the web view out inside the top safe area and ignores only the bottom and horizontal edges (`.ignoresSafeArea(.container, edges: [.bottom, .horizontal])`), with a full-screen black background behind the status bar. YouTube's mobile page assumes browser chrome sits below the status bar and does not pad its own header, so starting the web view below the top inset is what keeps YouTube's search row, menus and back button below the status bar / Dynamic Island like the native app. Because the web view no longer extends under the status bar, `scrollView.contentInsetAdjustmentBehavior` stays `.never`.

**Behind the status bar (build 78).** On iOS 26 and later, `layoutBrowseWebView()` extends only the browse web view up under the status bar, on YouTube hosts. `obscuredContentInsets` keeps YouTube's fixed elements below the status bar while the feed scrolls behind it. `rootView`, the watch web view, the miniplayer and their covers keep the coordinates described above; `topStrip` paints the status bar area black while a video is full screen. `BrowseTopView` draws the area: the header's color while the header shows (`#212121` for the open search box, black for Shorts), a blur over the feed once it has scrolled away. `top-bar.js` reports which.

- The page can't draw there itself: WebKit clips fixed elements to the area below the inset.
- Two system layers would cover the feed with a solid band, so both are off: UIKit's `topEdgeEffect`, and WebKit's color extension view through the private `_setShouldSuppressTopColorExtensionView:` (set by KVC after a `responds(to:)` check). If that setter goes away, the band returns in place of the blur; nothing else breaks.
- Before iOS 26 the web view stays below the status bar, over the page's `#0F0F0F`.

**Pull to refresh (build 50).** `BrowserController` sets a native `UIRefreshControl` on the browse web view's scroll view and calls `reload()` on pull. It is attached only on Home (`m.youtube.com`, path `/`, no `#fragment` such as an open menu's `#bottom-sheet`), tracked by observing `webView.url`, so other pages and menus cannot be reloaded by accident. A full reload is used because clicking YouTube's Home tab does not refresh the feed (TESTING.md 8.12a). Videos play in `watchWebView`, so the miniplayer is unaffected.

**Home loading skeleton (build 76).** App launch and pull-to-refresh both show `HomeLoadingCoverView`, a skeleton of the feed with no spinner. The refresh control is kept only for its gesture; its spinner is clear. The cover is a subview of the browse web view, so the miniplayer and videos stay above it. It goes away once a `/watch` link takes up space on the page (checked every 150 ms from `didCommit`), because `didFinish` can come before YouTube draws the feed. It also ends 3 s after `didFinish` without videos, on a failed load, on leaving Home, and after 10 s.

**Hardware-decode policy (v0.8.0, corrected from v0.7.0).** The two `_mediaContentTypesRequiringHardwareSupport*` keys are private `WKWebViewConfiguration` API (no Entitlements change, no App Store distribution). `WebViewConfigurationBuilder` sets them through KVC only after `responds(to:)` checks, reads back the value, and falls back to `codec-guard.js` if the accessors disappear. The list now contains only `av01`/`av1`; HEVC defaults are preserved. The builder always injects a one-line `window.__onlyuMediaPolicy` document-start script.

`codec-guard.js` v0.2.0 never hides VP9 or AV1 on its own; WebKit is the authority. It only refuses 10-bit VP9 (Profile 2, e.g. `vp09.02.50.10`), which is software on Apple silicon, and only where WebKit says it is supported and the native policy is inactive. `MediaSource.isTypeSupported`, `HTMLMediaElement.canPlayType` and `navigator.mediaCapabilities.decodingInfo` are all covered. Tradeoff: this is private API, acceptable only because Onlyu is personal-use and sideloaded; if a future iOS removes the selectors, the JS fallback still hides software 10-bit VP9 and everything else keeps working.

**Measured on the iPhone 14 Pro (A16), iOS 27.4, 2026-12-20.** The v0.7.0 conclusion ("third-party web views have no hardware VP9") was wrong for current iOS. `VTRegisterSupplementalVideoDecoderIfAvailable` became public on iOS 26.2, and WebKit's GPU process calls it, so VP9 hardware decode never round-trips through our process. A document probe inside WKWebView reports `navigator.mediaCapabilities.decodingInfo` for VP9 2160p60 (8-bit and 10-bit) as `supported=true, smooth=true, powerEfficient=true`, and AV1 2160p60 as `supported=false`; `VTIsHardwareDecodeSupported` in the app process is still irrelevant. The official YouTube app plays the same test video as `vp09.00.50…` 2160p with 0 dropped frames. v0.7.0's VP9 requirement and VP9 hiding were what made YouTube pick `itag 299` (H.264) and stop at 1080p; build 22 shows `vp09` again in Onlyu's Stats for nerds. Remaining risk: if WebKit's ABR or our injected scripts still cause jank at 60 fps, measure with `getVideoPlaybackQuality()` / `requestVideoFrameCallback` before blaming decode.

## 4. Injected script modules

Scripts are plain `.js` files in `Onlyu/Scripts/`, copied into the bundle as resources, and turned into `WKUserScript`s by `ScriptLoader` in this fixed order:

| Order | File | Injection time | Frames | Purpose |
| --- | --- | --- | --- | --- |
| 0 | `page-idle.js` | document start | top frame | Holds the repeating timers of other modules and rests them while this web view is covered (`window.__onlyuPage`) |
| 1 | `codec-guard.js` | document start | all | Leave VP9/AV1 to WebKit; hide only software 10-bit VP9 when WebKit reports it and the native policy is inactive (YouTube hosts only) |
| 2 | `adblock.js` | document start | all | Hook network/JSON, prune ad fields, dismissal helpers |
| 3 | `background.js` | document start | all | Fake page visibility, swallow lifecycle events, expose `window.__onlyuBg.resume()` |
| 3b | `native-audio.js` (spike) | document start | top frame | Capture YouTube's audio stream URL + playback state for the native `AVPlayer` handoff (`window.__onlyuNativeAudio`, `window.__onlyuHandoff` shim) |
| 3c | `native-video.js` (Phase 0 spike, **dormant**) | document end | top frame | Only injected with `ONLYU_NATIVE_VIDEO_SPIKE=1` after the Phase 0 no-go. Hybrid native video overlay: player rect, hide web video pixels, pause/mute, restore web; `window.__onlyuNativeVideo` |
| 4 | `fullscreen.js` | document start | all | Make `requestFullscreen` route to `video.webkitEnterFullscreen()`; expose PiP helpers |
| 5 | `ui-cleanup.js` | document end | all | CSS/JS cleanup: banners, feed ads, dark theme |
| 5b | `top-bar.js` | document end | top frame only | Browse role: report whether YouTube's header shows, and its mode, for the blur behind the status bar (`topBar`) |
| 6 | `queue-bridge.js` | document end | all | Inject "Play next/last in queue" into YouTube's three-dot video menu, report watch-player events/navigation, expose `window.__onlyuQueue` (top YouTube frame only) |
| 6b | `watch-lifecycle.js` | document end | top frame only | Retained watch document lifecycle (watch role only): report SPA-router readiness (`watchShell` settle `ready` + strong `router` signal) and route id changes (`watchRoute`); `window.__onlyuWatch.navigate(id, token)` SPA-navigates via a synthetic `/watch` anchor, `attach(id, token)` arms a hard-loaded route, `suspend()` keeps a hidden retained page silent; reports `watchStage` (`route`/`ui`/`playing`/`frame`/`failed`, or `boot-stalled` when a full load has a player but no app after 3 s) and performs one-shot autoplay nudges while the target route/player data settle |
| 7 | `miniplayer.js` | document end | top frame only | Miniplayer (Stage 2): enters card mode inside the watch web view (viewport-filling CSS, in-player chevron, pause/play/close/tap-to-expand controls), posts `miniplayer active` (native shrinks the watch web view to the card frame over the untouched browse web view), expand/close post `action:"expand"|"close"`; exposes `window.__onlyuMini` |
| 8 | `watch-router.js` | document end | top frame only | Stage 2 router: browse `/watch` link taps → `openWatch` with optional title/thumbnail metadata for the native loading cover; watch back → `watchExit`; watch home link/logo button → `tabSelect home` |
| 9 | `tab-bar.js` | document end | top frame only | Native bottom tab bar support: hide YouTube's pivot bar with opacity/pointer-events (keeping its layout so the avatar image lazy-loads), report selected tab + avatar URL (`tabState`), expose `window.__onlyuTabs.select(key)` clicking YouTube's real pivot tab for SPA navigation. Shorts has no pivot bar, so there it follows a link inside `ytm-app` (build 79) |

`WebViewConfigurationBuilder` adds one tiny bootstrap `WKUserScript` before the modules (`window.__onlyuMediaPolicy = { version: 1, hardwareDecodeRequired: bool }`). It is not a separate module: it only tells `codec-guard.js` whether WebKit is already enforcing hardware decode.

Rules for every module:

- **Idempotent guard** on a namespaced global (`window.__onlyuAds`, `window.__onlyuBg`, …). Never define bare globals.
- **Version constant** (`var VERSION = "0.1.0"`) and a `scriptInstalled` bridge message at the end of the IIFE.
- **Fail soft**: wrap the whole IIFE in `try { … } catch (e) { postLog(...) }`. A broken adblock script must never stop playback.
- **No external network calls** from scripts, except to the `onlyu` message handler.
- **No remote code loading.** Changes ship as app updates.

The per-module specs (hooks, pruned fields, selectors, bridge messages, failure modes) are in [USERSCRIPTS.md](USERSCRIPTS.md).


**Phase 0 native video spike (`NativeVideoSpike.swift`, `native-video.js`) — DORMANT after the 2026-12-21 no-go.** The diagnostics spike validated AVPlayer/composition/overlay mechanics with a bundled clip but YouTube only serves SABR-only adaptive formats and the single direct muxed URL returns 403 even from the page itself; 11/11 alternate InnerTube clients are rejected. `NativeVideoSpikeFeature.isEnabled` is true only with launch env `ONLYU_NATIVE_VIDEO_SPIKE=1` or a build with that compile condition (added by `scripts/run-device.sh`); the no-go covers direct URLs only, and Test H (HLS) was refused in build 63 and played once in build 64, with dependability checks pending; otherwise `native-video.js` is not injected and the diagnostics section is hidden. `NativeAudioHandoff` remains active for videos that expose a direct audio URL; SABR-only videos use the web fallback.

## 5. JS ⇄ Swift bridge protocol

Channel: `window.webkit.messageHandlers.onlyu.postMessage(payload)`.
All payloads are plain objects with a `type` string. Unknown types are ignored (forward compatible). Native registers itself with a `WeakScriptMessageHandler` so there is no retain cycle with the web view configuration.

### Page → native

| `type` | Payload | When | Used by |
| --- | --- | --- | --- |
| `scriptInstalled` | `{ script, version }` | End of each module's IIFE | Diagnostics; confirms injection pipeline |
| `player` | `{ event: "playing" \| "paused" \| "ended" \| "ratechange" \| "timeupdate" \| "videoChanged", videoId, title, channel, currentTime, duration, rate }` | Main watch-player `video` events (throttled) and settled SPA navigations | Background state, queue sync/auto-advance, diagnostics |
| `queue` | `{ action: "addNext" \| "addLast", video: { videoId, title, channel, duration, thumbnailURL } }` | "Play next in queue" / "Play last in queue" tapped in YouTube's three-dot menu | `QueueCoordinator.add` → `QueueStore.add`; unknown actions and invalid ids are dropped |
| `stats` | `{ script, pruned, blocked, dismissed }` | When counters change (throttled) | Diagnostics counters |
| `log` | `{ script, level, message }` | Errors and milestones only | `os_log` / diagnostics |
| `navigation` | `{ url }` | `origin + pathname + search` changed (hash ignored) | Queue context, diagnostics |
| `miniplayer` | `{ state: "active" \| "closed", action?: "expand" \| "close" \| "lost" }` | Card opened (native shrinks watch web view) or closed (expand grows it back / close dismisses it / lost means YouTube removed the player: restored during a queue advance, otherwise dismissed) | Native watch-web-view frame animation |
| `openWatch` | `{ videoId, href, title?, thumbnailURL?, hasProgress? }` | Browse tap on a /watch link (`watch-router.js`) | Opens the video in the watch web view; optional metadata feeds the native loading cover |
| `watchShell` | `{ state: "ready" \| "router", reason, href }` | `ready`: settle/fallback readiness; `router`: YouTube's router really ran: `state-navigateend` on a page that isn't `/watch`, or `yt-navigate-finish` / `yt-page-data-updated` (`watch-lifecycle.js`) | `ready` enables direct hard-load attach; `router` is the stronger prewarm-ready proof (and may also attach a hard-loaded request) |
| `watchStage` | `{ token, videoId, stage: "route" \| "ui" \| "playing" \| "frame" \| "failed" \| "fallback-hard" \| "boot-stalled", elapsedMs }` | Readiness of the native watch request identified by `token` (`watch-lifecycle.js`) | Reveal gate for the loading cover; stale tokens are ignored |
| `watchRoute` | `{ videoId, href }` | The watch document's `/watch?v=` id changed (initial or SPA) | Keeps `currentWatchVideoId` aligned without a native page load |
| `watchExit` | `{}` | Watch back control (`watch-router.js`) | Dismisses the watch presentation to browse (document retained) |
| `tabState` | `{ active: "home" \| "shorts" \| "subscriptions" \| "you" \| null, avatarURL: string? }` | Browse pivot-bar selection / avatar changed (`tab-bar.js`) | Native `OnlyuTabBar` highlight + You avatar |
| `topBar` | `{ visible: bool, mode: string }` | YouTube's browse header slid in or away, or changed mode (`browse`, `searching`, `shorts`, …) (`top-bar.js`) | `BrowseTopView`: solid color or blur |
| `tabSelect` | `{ tab: "home" }` | Watch top-left logo or `/` link tapped (`watch-router.js`) | Same path as tapping the native tab: miniplayer + browse tab switch |

### Native → page

Native drives the page with `evaluateJavaScript`. Two kinds of calls:

- **Queue** (`BrowserController: QueuePlaybackHost`): `window.__onlyuQueue.probe(id)` reports how a requested video is doing; `.getState()` and `.sweep()` are for diagnostics. Videos are opened only by the watch coordinator (`window.__onlyuWatch.navigate`).
- **Module hooks** exposed as namespaced functions: `window.__onlyuBg.*` (background), `window.__onlyuFs.enterPiP()` (fullscreen/PiP), `window.__onlyuQueue.*` (queue), `window.__onlyuWatch.navigate(id, token, audible)/attach(id, token, audible)/suspend()/state()` (retained watch lifecycle), `window.__onlyuMini.canStartAt/prepare/commit/cancel/enter/exit/expand/state` (miniplayer), `window.__onlyuTabs.select(key)/state()` (native bottom bar).
- **Watch open coordinator (`BrowserController`).** `openWatch` creates the watch web view on first use and hard-loads the requested URL. `dismissWatch` suspends playback and keeps the document in the hierarchy behind browse rather than destroying it. A later open with `watchDocumentReady && watchSpaReady` calls `window.__onlyuWatch.navigate(id, token)`; a hard load calls `attach(id, token)` when the new document reports `watchShell`. A native thumbnail cover is shown from tap until the request reports `ui` plus playback (`playing`/`frame`), with a 0.8 s UI-only grace period and a 6 s hard cap. The hidden retained view is released on a memory warning. On `boot-stalled` (a covered hard load whose player started but whose app script did not) the same URL is loaded once more behind the cover with a fresh 6 s cap; uncovered queue advances are never reloaded, and a second stall is revealed by the cap. If iOS kills a page's process, `webViewWebContentProcessDidTerminate` logs which view and loads it again. `ONLYU_WATCH_PERF=1` turns on the JS lifecycle's timestamped `watch-lifecycle perf …` logs in Diagnostics. Retained SPA opening and the synchronized reveal were confirmed on device on 2026-12-22.
- **First-open watch prewarm (`BrowserController`, Step 4).** After the browse web view's `didFinish`, an `NWPathMonitor` one-shot policy check schedules a lightweight watch-role shell at `https://m.youtube.com/` ~1.7 s later (once per launch). Default policy runs on both Wi-Fi/Ethernet and cellular whenever the path is satisfied and not constrained; Low Data Mode (`isConstrained`) skips with `prewarm skipped (low-data-mode)`. `ONLYU_WATCH_PREWARM=0` disables it (`prewarm skipped (disabled)`); `ONLYU_WATCH_PREWARM=1` forces it whenever the path is satisfied even in Low Data Mode. It never loads a watch URL or media: the view is full-sized but inserted below opaque browse, `watchPresentation` stays `.hidden`, no cover/current video/player ownership is created, and `ui-cleanup.js` keeps rejecting feed preview playback. State machine: `idle → scheduled → loading → ready → released`, with terminal `failed`, `cancelled (user-open|background|memory-warning)`, `disabled`, `skipped (low-data-mode|offline|background)`. Readiness requires the JS `watchShell state:"router"` signal (on m.youtube.com it comes from `state-navigateend`), not the 900 ms settle timer; the shell timeout is 10 s (monitored for lost connectivity). On timeout/failure the shell view is stopped/released and ready flags reset. `openWatch` cancels a scheduled/loading prewarm (a tap during loading immediately hard-loads the target into the same web view), uses the retained SPA path when ready, and suppresses any later retry. Prewarm and target `WKNavigation` handles are tracked separately: `didCommit` only resets the target request for the stored target navigation, and the target-video-id `href` check on `watchShell` is a second guard against a late cancelled-prewarm commit/message. Memory warnings release a prewarm-only hidden view with `released prewarm shell (memory-warning)`. Diagnostics logs the prewarm lifecycle and the snapshot includes `Watch prewarm: <state>`; the JS perf flag emits `perf router-ready`.
- **Native bottom tab bar (`OnlyuTabBar.swift`).** `ContentView` lays out `WebViewContainer` and `OnlyuTabBar` in a `VStack`, so the web views and the miniplayer card end above the bar (the bar paints its dark frosted background down behind the home indicator). The bar mirrors YouTube's mobile pivot bar: exact Home/Shorts/Subscriptions SVG paths bundled as template assets (`TabHomeOutline/Filled`, `TabShortsOutline/Filled`, `TabSubsOutline/Filled`), the signed-in avatar from `.pivot-you img`, 56pt content height + bottom safe area, and the sampled dark navy gradient/hairline. `tab-bar.js` hides YouTube's own pivot bar with `opacity: 0; pointer-events: none` (not `display:none` — the avatar is lazy-loaded only while the bar has a layout box) and clicks the real `.pivot-*` tab so YouTube's SPA router handles navigation without reloading home. Tapping a tab while the watch view is full-screen enters the miniplayer card first (fallback: dismiss after 0.7 s if the page cannot enter), keeping playback alive while the browse view switches.
- **Miniplayer calls are synchronous with respect to painting.** The gesture coordinator runs `canStartAt`/`prepare`/`commit` from a touch handler and waits for the result on the runloop (bounded ~0.2 s); the page handlers are pure DOM/player calls so they return in the first turn. `commit` must keep that contract.

Keep the set of native → page calls small and documented here when added.

### Message handling rules

- Handle messages on the main actor.
- Never trust payload shapes blindly: decode with `JSONSerialization`/`Codable` and bounds-check numbers.
- Log at debug level only; counters update the diagnostics model.

## 6. Content rule list

`Onlyu/Resources/adblock-rules.json` is an array of WebKit content-blocker rules compiled once via `WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "onlyu-adblock-rules-v1", …)` and added to `userContentController` before the first page load.

- Rules use only `block` actions in v1. CSS hiding stays in `ui-cleanup.js` so it can react to YouTube's DOM changes without a rebuild.
- Keep rules conservative: never block `googlevideo.com` or `youtubei` broadly, since legitimate video and API traffic uses those hosts. Only block unambiguous ad hosts and ad-only paths (`/pagead/`, `/api/stats/ads`, etc.).
- Bumping the rule set = bump the identifier suffix (`-v2`) or call `removeContentRuleList` first, because the store returns the previously compiled list for an existing identifier.

## 7. Native services and data model

### `QueueStore` (Phase 5, `Features/QueueStore.swift`)

```swift
struct QueueItem: Codable, Identifiable, Equatable {
    let id: UUID              // per-entry id; a video is only in the queue once
    let videoId: String       // YouTube id
    var title: String
    var channel: String?
    var duration: TimeInterval?
    var thumbnailURL: URL?
    var addedAt: Date
}
```

- `@MainActor final class QueueStore: ObservableObject`; persisted as JSON at `Application Support/Onlyu/queue.json` with `{ version, items, currentItemID, repeatEnabled, shuffleEnabled }` on every mutation and loaded in `init`, entry by entry, so one unreadable item is dropped on its own. Thumbnail fallback: `https://i.ytimg.com/vi/<id>/hqdefault.jpg`.
- Mirrors YouTube Premium's mobile queue: the currently playing video is part of the list (`currentItemID`), items before it stay as history so the header reads `Queue • position/total` (e.g. `Queue • 2/4`).
- `add(_:placement:nowPlaying:)` (`Placement.next | .last`) — seeds `nowPlaying` as the current item when the queue was empty and something was playing; re-adding a queued video refreshes its metadata and moves it to the requested slot instead of duplicating; an empty queue with nothing playing gets the video as its single current item and returns `startPlayback: true` so the coordinator starts it.
- `advance()` — the next upcoming item, or `nil` after the last one. Shuffle picks among upcoming items and moves the pick next to the current one, so skipped items stay upcoming and each plays once. Repeat starts again from the top, reshuffled when shuffle is on.
- `makeCurrent`, `bringToCurrent`, `insertCurrent`, `replaceCurrent`, `refresh` (metadata), `remove(itemID:)`, `move(itemID:onto:)` (the dragged row takes the target's place; the current row never moves and upcoming rows never move above it), `clear()` (also resets repeat/shuffle).

### `QueueCoordinator` (`Features/QueueCoordinator.swift`)

Every rule about *when* the queue changes. It has no WebKit dependency; `scripts/tests/queue` compiles the real file and runs it on the Mac.

- **What is playing** comes from the watch view's events, or from the video the user just opened, whichever view the ⋮ menu was in. Adding starts playback only when the queue is empty and the watch view is closed.
- **Videos outside the queue** become the current item and the queue continues after them. A current item that hasn't played yet (a restored queue, or one interrupted while loading) keeps its turn. A video opened but abandoned before it played is removed again.
- **Transition:** after `ended`, the coordinator waits for one specific video. Events from any other are ignored until it plays or the user opens something else.
- **Failures:** the page is probed every 5 s. Unavailable videos are skipped at once, silent ones after 15 s. Loaded but paused counts as started; time offline doesn't count, and the video is requested again afterwards. It stops after one pass. If YouTube's own video started instead, that video is kept and the queue continues after it.
- **Lock screen:** `next()` moves to the next queued item; with none, `BrowserController` opens YouTube's up-next video (`__onlyuQueue.upNext()`). `previous(position:)` goes back one item within the first 3 s, otherwise the video restarts.
- **Views:** auto-advance and lock-screen skips use `.keepCurrentView`; tapping a row uses `.fullscreen`. In the miniplayer or off screen `openWatch(keepsView:)` shows no cover and doesn't gate the audio. A background task covers the gap from `ended` to 3 s after the next `playing`.

- UI (`Features/QueueView.swift`): `QueuePanelView` sheet (large detent, hidden system drag indicator, #0F0F0F background, header `Queue • n/total` + X, repeat/shuffle toggles + ⋮ "Clear queue", scrollable rows with ≡ drag handle using `.draggable`/`.dropDestination`, 16:9 thumbnail + duration badge, gold ring + waveform badge on the current row, trailing ⋮ menu with "Play now"/"Replay" and "Remove from queue") and `QueuePillView` capsule (`Queue • n/total`, bottom padding 12 above the native tab bar) shown only while the queue is non-empty and the sheet is closed. Wired in `ContentView` as a bottom overlay + `.sheet(isPresented: $model.isQueuePresented)`.

### `PlaybackAudioSession` (Phase 0)

- `UIBackgroundModes = [audio]` in `Config/Info.plist`.
- Category `.playback` / mode `.moviePlayback` with option `.mixWithOthers` is the baseline set at app launch (`OnlyuApp.init`), left **inactive** in the foreground. Since build 36 `PlaybackAudioSession` has two modes: the baseline **mixable** session for foreground listening, and an **exclusive** non-mixable session (`activateExclusive()`, no `.mixWithOthers`) activated by `NativeAudioHandoff` — and since build 40 by `WebFallbackRemoteControl` for locks where the web `<video>` is the audible source — because iOS only lets a non-mixable app own Now Playing / lock-screen controls (build 39 log proved the mixable session never receives remote `pause`/`play` commands: `remote-control: installed … live=mixable` with no `pause received`). Build 41: `NativeAudioHandoff.restoreMixableIfExclusive` only downgrades when the handoff itself upgraded the session, so a not-ready handoff abort no longer drops the web-fallback exclusive session. Build 37: `activateExclusive()` changes the category in place on an already-active session (no deactivate/reactivate, which could stall the AVPlayer mid-handoff) and is called in `unmuteAfterHandoffSeek` **after** the handoff seek, immediately before unmuting. The 500 ms handoff tick re-asserts it (re-applying the category / `setActive(true)` if WebKit reset or deactivated the shared session); `activate()` re-asserts exclusive once the handoff owns it; route changes and media-services resets are logged/re-asserted by `BackgroundPlaybackKeeper`. `returnToMixableActive()` drops back to the active mixable baseline on abort/skip/end; `BackgroundPlaybackKeeper.didBecomeActive` calls `restoreForeground()` (deactivate + mixable, inactive) before WebKit resumes. Device-confirmed on build 37 (2026-12-20): the exclusive session survived a lock (`live=exclusive` on every tick) and the native player advanced under lock (`playerT 1.86 → 4.67`), with unlock handing the web video back at `4.99`.
- **Device findings (2026-12-20, build 32):**
  - An active non-mixed main-process `AVAudioSession` interrupts WebKit's audio when the watch video goes audible (unmute). Logs showed `press target=div.ytp-unmute-box` → `audio interruption began (reason=0 category=AVAudioSessionCategoryPlayback mode=AVAudioSessionModeMoviePlayback otherAudio=true)` → WebKit paused the `<video>` (`playback controls shown (paused)`); no `audio interruption ended` ever arrived, so the pause stuck.
  - Removing `setActive(true)` from `configure()` alone was not enough: `didBecomeActive` (fires at launch) and `willEnterForeground` still re-activated the session. Only when activation was removed from both did the unmute interruption disappear.
  - `.mixWithOthers` prevents activating the session at `willResignActive` from interrupting WebKit's already-playing audio (`audio interruption began … otherAudio=false` right after `willResignActive audioSession=ok`); background playback continues under lock.
  - `activate()` is now called only on `didEnterBackground` and after interruption `.ended` (`willResignActive` only snapshots intent since `prepareDeparture()` was added) — never while the app is in the foreground (not at launch, not on `didBecomeActive`, not on `willEnterForeground`).

### `BackgroundPlaybackKeeper` (Phase 3)

Owned by `BrowserController`; created after the web view. Listens on `NotificationCenter` (main queue):

| Notification | Action |
| --- | --- |
| `UIApplication.willResignActiveNotification` | Snapshot playback intent with `prepareDeparture()`. Temporary inactivity leaves the audio session and player ownership unchanged. |
| `UIApplication.didBecomeActiveNotification` | End background work and call `enterForeground()`. Restore the audio session and native handoff only after actual background entry. A transient interruption can restore playback if the same video was playing and the user did not pause it. |
| `UIApplication.didEnterBackgroundNotification` | Activate the audio session, start the native handoff (or stand it down when the pause guard is armed) and call `leaveForeground(keepWeb)` to commit the background cycle. Install web fallback remote controls when appropriate. Begin the background task and run up to 20 resume attempts 150 ms apart. |
| `UIApplication.willEnterForegroundNotification` | Cancel the resume task, end the background task. Does **not** re-activate the audio session (it is already active from backgrounding and must stay inactive once in foreground) |
| `AVAudioSession.interruptionNotification` `.began` | Evaluate `window.__onlyuBg.interruptionBegan()` (true when playing, or when a pause the user did not make landed within the last 1.5 s, because WebKit often pauses first) and remember the answer in `wasPlayingAtInterruption`; diagnostics log `audio interruption began (reason=… category=… mode=… otherAudio=… nativePrepared=…)` and `interruption began: wasPlaying=… nativePrepared=…` |
| `AVAudioSession.interruptionNotification` `.ended` | If the system passed `.shouldResume`: re-activate the audio session; if `nativeHandoff.isPrepared`, resume the native player; else if the video was playing when the interruption began, evaluate `window.__onlyuBg.resumeAfterInterruption()` and log/diagnostics on success |

The page-side counterpart is `background.js` (docs/USERSCRIPTS.md §2): visibility spoof, swallowed lifecycle events that never overwrite the `leaveForeground()` snapshot, a **3 s** transition window (v0.4.8; system pre-pause accepted up to 3.5 s before `willResignActive` when not user-initiated) with a pause event net and a 250 ms page-side self-heal interval that since v0.4.9 is also a stall watchdog (ghost playing: `paused=false` but `currentTime` frozen → pause+play kick for up to 8 s, then pause so Now Playing matches; confirmed working on device build 33, 2026-12-20), and the JS entry points `leaveForeground()`, `enterForeground()`, `resume()`, `isPlaying()`, `resumeAfterInterruption()`, plus (v0.5.2) `remotePause()`, `remotePlay()`, `remoteToggle()`, `remoteSeek(t)`.

### `BackgroundPauseGuard` (build 55, `Web/BackgroundPauseGuard.swift`)

On background entry WebKit's `WKContentView _applicationDidEnterBackground` interrupts every media element with video (PiP and external playback are exempt), which is an audible gap. The guard replaces that private method at launch, after checking that the class and method exist (otherwise it logs `pause guard: unavailable` and nothing changes).

- The original is skipped only for the web view that owns playback, and only while armed. The keeper arms it on `willResignActive` when `canSkipBackgroundPause()` is true (USERSCRIPTS.md §2.1 item 9) and disarms on `didBecomeActive`.
- A lock-screen pause or headphone disconnect while away delivers the skipped call, so the page can go idle.
- `_applicationWillEnterForeground` is untouched. All recovery paths above remain as the fallback. If the answer from the page arrives after WebKit's call, the call goes through as before.
- Risk: the page is not told it is in the background and may keep drawing; watch battery and heat. If it misbehaves, remove the guard and keep the gap log.

**No player switch while armed (build 58).** Before build 58 the native audio handoff still ran on lock even though the web video was no longer paused, and switching players was itself the break (on lock and again on unlock). `handleDidEnterBackground()` reads `isArmed` once: if true it calls `NativeAudioHandoff.standDown()` instead of `willResignActive()`, and `leaveForeground(true)` on the page. The muted native player stays silent, unlock neither seeks nor restarts the web video, and `WebFallbackRemoteControl` owns the lock-screen controls throughout. The handoff remains the fallback whenever the guard isn't armed (fullscreen, PiP, a lock faster than the arm, hook unavailable).

### `NowPlayingCenter` (`App/NowPlayingCenter.swift`)

The only code that touches `MPRemoteCommandCenter` and `MPNowPlayingInfoCenter`. `NativeAudioHandoff` and `WebFallbackRemoteControl` attach as `.native` / `.web` and publish a `NowPlayingEntry`; native outranks web for both commands and publishing. Previous / next go to `BrowserController`. Artwork is the video's 16:9 thumbnail. Before a skip or queue advance off screen, `BackgroundPlaybackKeeper.willSwitchVideo()` holds a background task, releases the native player, clears the web pause latch and calls `__onlyuBg.expectNextVideo()`.

Since build 75 the native player also reclaims the lock screen after a swap to the next video (`reclaimLockScreen`: exclusive session, then `NowPlayingCenter.reclaim()` re-adds the targets), and again if the session is found lost while playing in the background.

**Fewer writes (build 89).** iOS counts the position on by itself, so `NowPlayingWrites` (`Features/NowPlayingEntry.swift`) lets the native player write only when the video, title, duration or rate changes, when the position is over 1 s off what iOS shows, or every 30 s off screen (5 s in front). A video change, background entry and `reclaim()` always write. The buttons are still checked every second, because WebKit changes them, but only a wrong one is set.

### `WebFallbackRemoteControl` (builds 40–41)

Small `@MainActor` controller owned by `BackgroundPlaybackKeeper`, created alongside `NativeAudioHandoff`. It gives the web-fallback lock (no native handoff owning playback) the lock-screen controls that only the native handoff had before:

- **Install** (after `leaveForeground` reports playing): `beginReceivingRemoteControlEvents()`, add `MPRemoteCommandCenter` targets for `play`/`pause`/`togglePlayPause`/`changePlaybackPosition`, upgrade `PlaybackAudioSession.activateExclusive()` (log `remote-control: installed (web fallback) exclusive=… session=…`), publish `MPNowPlayingInfoCenter` from the page (`now playing: published …`).
- **Install is cancellable**: `install()` waits for the page's PiP state, so `uninstall()` always bumps the generation, even before the controller is active. A late install is dropped if it was superseded or the app is active again; taking the exclusive session on screen would pause WebKit.
- **Headphones**: `BackgroundPlaybackKeeper` handles `.oldDeviceUnavailable` when the previous route was external. It pauses the native player, the web fallback, or the page (`__onlyuBg.routeLost`), whichever owns playback, and cancels a handoff still in progress.
- **Refresh tick** (build 61): every 500 ms for 30 s after install and for 30 s after any remote command, play/pause or video change (seen by a tick, or `videoWillChange()`), audio interruption or route change other than a category change; otherwise every 2 s. Each change of pace logs `remote-control: refresh every … s`. A change made in the page while slow can take up to 2 s to show. `NativeAudioHandoff`'s own 500 ms loop is unchanged.
- **What a tick does**: remove only our stored tokens and re-add them (WKWebView can wipe targets), re-assert the exclusive session (`remote-control: exclusive session re-asserted …`), and query the page (`document.title`/`navigator.mediaSession.metadata` + `<video>` duration/currentTime/rate/playing) to refresh Now Playing elapsed/rate/state. While `NativeAudioHandoff.isHandoffActive` is true the tick skips session/Now Playing publication and every handler logs `… ignored (native handoff active)` / declines, so the two owners never fight.
- **Remote commands**: `NowPlayingCenter` routes them here; handlers log `remote-control: pause received (web fallback)` / `-> handled`, evaluate `__onlyuBg.remotePause()` / `remotePlay()` / `remoteToggle()` / `remoteSeek(t)`, then republish Now Playing immediately. `background.js` sets `userPausedInCycle`, stops the heal timer and pauses the video; the pause-net logs `pause after remote user pause -> respected`, `resume()` reports `skip:user-paused`, the stall watchdog leaves it alone, and `enterForeground` does not undo it (even inside the 3 s window / 500 ms return tolerance). `remotePlay()` clears the flag, plays, and restarts the watchdog.
- **Uninstall** (`didBecomeActive`): remove our targets, clear Now Playing (`now playing: cleared (web fallback)`), log `remote-control: removed`; `PlaybackAudioSession.restoreForeground()` then restores the inactive mixable baseline.

**Device result (build 41, 2026-12-21):** user confirmed "lock screen controls show and video plays and pauses from lockscreen fine". The log showed `audio interruption began (reason=0 … otherAudio=true nativePrepared=0)` immediately after entering background while the session was momentarily mixable (before the 500 ms re-assert to `live=exclusive`), yet audio kept playing and controls worked; the late WebKit system pause at `3166 ms` was correctly treated as a user pause. Earlier builds pinned the failure chain: build 39 had the mixable session and received no remote commands; build 40 armed the handoff on a native alt-client candidate while `AVPlayerItem` was `item=unknown`, so the page yielded immediately and aborted 1.6 s later to a frozen web clock (no audio, no usable controls); builds 38/39 logs had `candidate=0` because the candidate came from Swift's alternate-client probe rather than the page's `inspectPlayerResponse`.

**Lock-transition finding (device log 19:42, build 32):** locking produces multiple WebKit pauses, not one — `pauseDelta=-45` before `willResignActive`, `elapsed=518 ms` and `elapsed=1521 ms` after. With the old 1 s window the 1521 ms pause was classified as a user pause (`pause after transition window -> treated as user pause`), the self-heal timer stopped, and native `resume()` reported `skip:window-expired` → audio stayed paused under lock. Widening `TRANSITION_WINDOW_MS` to 3000 ms and matching the keeper's 20 × 150 ms retries fixed lock-screen playback; a lock-screen/Dynamic-Island pause made after 3 s is still respected.

### Top-controls portal (v0.9.4, embedded player only)

The embedded (in-page) watch player's top row — autoplay, CC, gear, Onlyu's PiP button and
the miniplayer chevron — lives in one portal: `<div data-onlyu-top-controls="1">` as the last
child of `.player-controls-content` inside `#player-control-overlay` (the same stacking
context as YouTube's `div.player-controls-background` tap surface, painted above it). The
real YouTube buttons are moved into the portal with capture-phase press isolators; Onlyu's
PiP and chevron are portal children. Since `fullscreen.js` v0.2.7 a single auto-hide state on
`<html>` (`data-onlyu-playback-controls`) owns both the portal and YouTube's playback chrome:
playing hides both after ~1.2 s, and since v0.3.3 each tap on the video or on empty overlay
space (including the wrappers around the buttons) toggles both at once. Buttons, the scrubber
and menus never hide them. Only one toggle happens per tap: the mouse and click events iOS
sends after the touch are ignored. Pausing or ending brings both up until tapped. Native fullscreen (`video.webkitEnterFullscreen()`)
is untouched. The PiP button and portal appear only on video pages (`/watch`, `/shorts`; v0.3.4). Details: USERSCRIPTS §3.9. YouTube tracks
fullscreen separately from the video element; since v0.3.5 that state is reset when the video is
really inline (USERSCRIPTS §3.11).

### YouTube mobile watch player: what we learned

Recorded after the v0.9.3 → v0.9.4 debugging rounds (builds 25–27), so the next change to the
embedded player does not repeat them.

- **DOM / stacking (m.youtube.com watch page):** `#movie_player` holds the video and its own
  overlays. The interactive top chrome lives in `#player-control-overlay`
  (under `#player-container-id`, which may be a sibling of `#movie_player` rather than its
  ancestor — so `#movie_player.contains(overlay)` cannot be relied on). Inside the overlay:
  `.player-controls-content` → `.player-controls-background-container` →
  `div.player-controls-background.contrast-audit-fixes` (a full-width transparent touch
  surface with YouTube's touchstart/move/end/cancel handlers), and `.player-controls-top` /
  `.player-controls-top-right` / `.ytwPlayerTopControlsHost` with the real autoplay, CC
  (`ytm-closed-captioning-button` / `yt-closed-captions-toggle-button`) and settings
  (`ytm-settings-button`, `.player-settings-icon`) buttons.
- **Why a layer inside `#movie_player` fails:** a z-index huge inside `#movie_player` only
  wins inside `#movie_player`'s stacking context. The overlay paints above that context, and
  its `.player-controls-background` gets every hit — `document.elementFromPoint` at the
  chevron / PiP returns `div.player-controls-background…`, and YouTube's overlay handler
  treats the tap as a video tap (scrub bar, pause, skip). A layer must be a **later sibling
  in the same stacking context as the background**: the last child of `.player-controls-content`
  (fallback `#player-control-overlay`), `position:absolute; inset:0; pointer-events:none;
  z-index:2147483647`. It then paints above the background, and its children with
  `pointer-events:auto` are the hit targets.
- **Move the real YouTube buttons; don't clone or iframe them:** `appendChild` into the portal
  keeps their click handlers, state and menus working. Tag them (`data-onlyu-top-kind`) and add
  capture-phase `stopPropagation` on pointer/touch/mouse down+up (no `preventDefault` on down,
  or WebKit will not synthesise the click) so a press on a control never reaches the overlay's
  touch surface. Re-scan after each move would read the moved rect — skip anything already in
  the portal and re-place from its stored slot (`data-onlyu-top-x/y/w/h`).
- **The overlay content can hide/fade itself** with the player autohide state
  (`.pointer-events-off`, opacity/visibility). `pointer-events:none` on an ancestor does not
  block children with `pointer-events:auto`, but opacity/visibility/display do. Forcing
  `.player-controls-content:has(> [data-onlyu-top-controls="1"])` permanently visible kept
  the portal usable but also defeated YouTube's autohide for pause / play / skip (those
  controls stayed up forever). v0.2.7 replaces that with `html[data-onlyu-playback-controls]`:
  shown forces the content visible; hidden forces it to `opacity:0; visibility:hidden;
  pointer-events:none` and disables pointer events on every descendant (a parent
  `pointer-events:none` alone does not stop children that set `auto`). Hide YouTube's own top
  bars (`player-top-controls`, `.player-controls-top`, `.ytp-chrome-top`) so no second copy
  appears.
- **Keep the tap surface and both groups in sync:** a short tap on the playing video
  (video surface or `.player-controls-background`; shown on release, so a swipe that starts
  there does not flash them) shows both the playback chrome and the portal; the 1.2 s timer
  hides both. Paused / ended keeps both visible. A press on a control or an open menu
  suspends the timer. Do not give the top row a second, independent
  show/hide rule — that is how the old build hid the portal on a video tap while YouTube's
  pause / skip stayed up. The native fullscreen player (`video.webkitEnterFullscreen()`) is a
  separate Safari-owned UI and must not be touched.
- **Scan scopes:** look for the YouTube top-row controls in `#player-control-overlay` /
  `.player-controls-content` / `#player-container-id` / `#movie_player` — never only in
  `#movie_player` (it has none of them on this page). If a scan finds nothing, log the overlay
  subtree (`tag.cls WxH@x,y` for the direct children) so the diagnostics sheet shows where
  YouTube put them.
- **Diagnostics that proved decisive:** `elementFromPoint` at each control's centre
  (`hit test: <kind> rect=… pe=… z=… hit=self|<node>`), the actual press target
  (`press target=<tag> video=<bool> kind=<…> portal=<bool> xy=…`), and `portal inside
  <parent>` / `portal scanned top controls: …`. A control whose hit is
  `div.player-controls-background` is under the touch surface; `portal=false` on a control
  press means the tap never reached the portal.
- **Every script that scans or shifts player controls must skip Onlyu's own controls**
  (`isOnlyuControl` / `isOnlyuNode`: PiP, chevron, card controls, and anything inside
  `[data-onlyu-top-controls]`) — build 24's PiP spacing pass shifted the chevron 45 px left
  off-screen.
- **Harness gotchas:** the stub `setInterval(sweep, 2000)` keeps Node alive, so harnesses call
  `process.exit(0)` after their checks; a stubbed `closest()` must handle comma-separated
  attribute selectors and walk ancestors (a bug there made `isOnlyuNode` silently false and
  hid the chevron from the portal); stub `getBoundingClientRect` should honour inline
  left/top for portal children when asserting hit tests; the real DOM moves a node out of the
  scan's scope, so tests must re-parent nodes when simulating re-renders.

### Unpinning watch-page chrome so it scrolls away (v0.7.3 → v0.7.5, device-confirmed 2026-12-21)

In the full-screen watch view, YouTube's mobile watch page pinning must be undone in two
separate places. Onlyu offers its own explicit chevron → miniplayer card, so the normal watch
page should scroll like a document.

- **Watch player (v0.7.3):** YouTube loads the player as a body-level
  `<div id="player-container-id" class="player-container sticky-player">` and its stylesheet
  makes `.player-container.sticky-player { position: fixed; top: 48px; left/right: 0;
  z-index: 2 }`. Its base `.player-container` rule is `position: absolute; top: 48px`, with
  the vertical space already reserved inside `ytm-watch` (`.player-placeholder-wrapper`), so
  restoring `position: absolute; top: 48px; height: auto; max-height: none; transform: none;
  transition: none` with `!important` keeps the player aligned with the placeholder and makes
  it scroll under the 48 px header and out of view. YouTube writes inline `top`/`height`/
  `transform` while scrolling, hence `!important`. `header-in-player` keeps `top: 0`. The
  top-controls portal and chevron live inside the player and therefore scroll with it. Scope
  the rule with `html:not(.onlyu-miniplayer)` (the card pins the same container fixed; its
  rule must stay in control) and `body:not(.page-shorts)` (Shorts keep their fixed player).
- **Watch-next chips row (v0.7.5):** the “All / From channel / Related / For you” row is the
  **outer** `<ytm-related-chip-cloud-renderer>`, which wraps `<ytm-chip-cloud-renderer
  class="chip-bar">`. YouTube's mobile CSS makes the outer node `position: sticky; top:
  calc(56.25vw + 96px); height: 0; opacity: 0; pointer-events: none; z-index: 20;
  transform: translateY(0)`, then its scroll observer adds `chips-fixed-positioning`
  (`position: fixed; left/right: 0`) and `chips-visible` (`opacity: 1; pointer-events: auto;
  transform: translateY(-48px)`) to that outer node and `slot-open` (also `translateY(-48px)`)
  to `.related-chips-slot-wrapper`. Overriding the outer node to `position: static;
  height: auto; opacity: 1; pointer-events: auto; transform: none; z-index: auto` (all
  offsets auto, transitions none) and neutralising both slot-wrapper transforms makes the
  row an always-visible, normal in-flow row at the top of the related section that scrolls
  with the page. **Do not target `ytm-chip-cloud-renderer.chip-bar` with the pinned classes
  (v0.7.4 bug):** that inner element never receives them, so the rule matches nothing and
  the row stays pinned with no visible change. Find the node that carries the class.
- **Why two rules:** the chips bar is independent of the player. After v0.7.3 the player
  scrolled away but the chips row (which YouTube pins at a different scroll threshold)
  remained fixed over the video, so both mechanisms must be neutralised. The card and Shorts
  are unaffected because both rules share the `html:not(.onlyu-miniplayer)
  body:not(.page-shorts)` scope. Details and version history: USERSCRIPTS §6 (v0.7.3–v0.7.5);
  manual rows: TESTING §8.9b.

### Miniplayer (chevron to enter, drag to move)

There is **no native gesture to enter the card**. The swipe path (`MiniplayerGestureCoordinator`,
`MiniplayerSwipeRecognizer.swift`) was removed in v0.9.2; the only user-facing entry point is
the chevron button injected at the top-left of the player by `miniplayer.js`
(`[data-onlyu-miniplayer-chevron]`). The card, its fades and its behaviour are documented in
USERSCRIPTS §6. The chevron sits in the player's top control row (any overlapping YouTube
control is shifted right with `translate`); it z-tops YouTube's overlays and the PiP button,
swallows `pointerdown`/`touchstart`/`mousedown`/`click` in capture so a tap is never read as a
video tap, and is hidden while the card is active.

**Moving the card (build 54).** A one-finger pan on the watch web view, enabled only in
`.miniplayer`, drags the card; on release it springs to the corner its projected centre falls in
(`BrowserController.miniplayerCorner`, saved in `UserDefaults`, default bottom-right). Bottom
corners sit just above the tab bar; top corners leave 48 pt for YouTube's header. Only the native
frame moves, so nothing navigates or reloads. The watch scroll view's pan waits for this one to
fail, and it runs alongside no other gesture except the three-finger diagnostics tap. Because the
card moves with the finger, native calls `window.__onlyuMini.setDragging` so the page does not
read the release as a tap. A root size change (rotation) cancels a drag.

**Rule: Onlyu's own controls are invisible to every other script's layout passes.** Both
`fullscreen.js` (`layoutPipButton` / `shiftControlLeft`, and CC detection) and
`miniplayer.js` (`layoutChevron`) skip `[data-onlyu-pip-button]`,
`[data-onlyu-miniplayer-chevron]`, `.onlyu-pip-button`, `.onlyu-miniplayer-chevron`,
`.onlyu-miniplayer-controls`, `.onlyu-mini-pause`, `.onlyu-mini-close`.
Card-body tap-to-expand is a window-capture listener in `miniplayer.js` (v0.6.1), not a DOM
overlay: it ignores any tap whose target is a control (portal autoplay/CC/gear, Onlyu
pause/close/PiP/chevron, YouTube miniplayer/play/pause controls, menus/dialogs) and expands
only for a non-control tap inside the card while `state.active`. The older
`.onlyu-miniplayer-tap` overlay div was removed because it sat below YouTube's
`#player-control-overlay` touch surface in the card's stacking context.

**Card surface and controls (v0.7.0/v0.7.1):** the native card is an opaque black watch
WKWebView (`isOpaque = true`, black backgrounds) with an 18 pt continuous corner radius. In card
mode `miniplayer.js` hides all watch chrome — `#player-control-overlay`,
`.player-controls-content`, the Onlyu top-controls portal, `.ytp-miniplayer-ui` and any sibling
overlay of `.html5-video-container` — using selectors specific enough to override
`fullscreen.js`'s `:has()`/portal `!important` rules. The card's own two buttons live in a fixed
body-level layer above the player (not inside `#movie_player`'s stacking context). Playback
state for the glyph comes from the tracked `state.cardPlayer`/`state.cardVideo` (the `<video>`
is authoritative: `!paused && !ended`; player state `1|3` is the fallback), not from
selector-dependent lookups; document-capture `play`/`playing`/`pause`/`ended` listeners keep it
synced across video replacement.
Build 24 failed because `fullscreen.js` shifted the chevron 45 px left off-screen.

### `DiagnosticsStore` + hidden diagnostics sheet (Phase 1, grows in Phase 6)

- `Features/DiagnosticsStore.swift` is an `ObservableObject` fed by `BrowserController` from bridge messages and native callbacks: installed script versions and install counts, content-rule state + rule count, page-load count, current URL, last `navigation` bridge URL, per-script stats, and a ring buffer of the last 120 logs. Every entry is mirrored to `os_log` through `Support/Log.swift` (categories `web`, `bridge`, `ads`, `background`, `pip`, `queue`, `diagnostics`; subsystem `com.knath88.onlyu`).
- Entry point: a three-finger double tap anywhere on the web view (`UITapGestureRecognizer`, simultaneous recognition enabled so YouTube's own gestures are unaffected) → `BrowserController.onHiddenDiagnosticsGesture` → `BrowserModel.isDiagnosticsPresented` → SwiftUI sheet with `DiagnosticsView`.
- `DiagnosticsView` shows: app version, content-rule state, scripts (expected modules with version + ×install count, or "not installed" in red), stats, current URL / last navigation event, recent logs. Actions: **Copy diagnostics** (plain-text `snapshot()`) and **Reload** (reloads the web view and dismisses).
- `Support/AppInfo.swift` supplies the `CFBundleShortVersionString` + `CFBundleVersion` string.

## 8. Navigation policy

| URL kind | Policy |
| --- | --- |
| `http`, `https`, `about`, `blob`, `data` | Allow inside the web view |
| `youtube://`, `intent://`, `vnd.youtube:`, `googlechrome://`, App Store links (`itms-apps://`) | Cancel (never leave the app via a scheme the page chose) |
| `target="_blank"` / `window.open` | `WKUIDelegate` loads http(s) URLs in the same web view and returns `nil`; non-web schemes are cancelled; `about:blank` popups are ignored so the current page is not blanked |
| Cancelled scheme navigations | Logged at info level; the matching `WebKitErrorDomain` code 102 / `NSURLErrorCancelled` provisional failures are ignored rather than logged as errors |

External links in the description (e.g. a creator's shop) also stay in the web view in v1. Adding "Open in Safari" as a long-press/link preview action is a later polish item, not required for the goals.

## 9. File map (current state)

```
Onlyu/
  App/
    OnlyuApp.swift                    @main, configures audio session
    BrowserModel.swift                Owns DiagnosticsStore + BrowserController + QueueStore + QueueCoordinator; tab/avatar state; sheet flags
    ContentView.swift                 Root view: WebViewContainer + native bottom bar + queue pill/sheet + diagnostics sheet
    OnlyuTabBar.swift                 Native pinned bottom bar (Home / Shorts / Subscriptions / You), vector icons, avatar, dark frosted background
    PlaybackAudioSession.swift        AVAudioSession helper
    NowPlayingCenter.swift            Lock-screen commands, Now Playing info and artwork
    BackgroundPlaybackKeeper.swift    Background task, resume retries, interruption handling (Phase 3)
    NativePlayer.swift                The native player (see §10)
    NativePlayerCard.swift            The card its menus are on, and their icons
    NativePlayerSheets.swift          The menu pages
    VoiceBoost.swift                  Makes speech clearer in the native player (iOS 27, docs/VOICE_BOOST.md)
    NativeStreamRequest.swift         Its one request per video to YouTube, and the request log entry
  Web/
    WebViewContainer.swift            UIViewRepresentable bridge to SwiftUI
    BackgroundPauseGuard.swift        Skips WebKit's pause on background entry (§7)
    BrowserController.swift           Owns both web views; watch navigation and reveal, tabs, WebKit delegates, hidden gesture
    HomeLoader.swift                  Loading Home at launch and on a pull: cover, feed check, timeouts
    WatchPrewarm.swift                When the hidden watch page is prewarmed; BrowserController loads and discards it
    PrewarmPolicy.swift               The rules it follows (network, Low Data Mode, override); no UIKit
    MiniplayerCard.swift              The miniplayer card's saved corner and dragging
    MiniplayerCardLayout.swift        Card size, corners and drag limits; no UIKit
    LoadingCovers.swift               Home and watch page skeletons
    BrowseTopView.swift               Color and blur behind the status bar
    NativeVideoSpikeHost.swift        Runs the native playback tests from Diagnostics
    WebViewConfigurationBuilder.swift WKWebViewConfiguration factory (see §3)
    ScriptLoader.swift                Loads Scripts/*.js → [WKUserScript] in fixed order
    ContentRuleStore.swift            Compiles/loads adblock-rules.json; reports rule count
  Bridge/
    BridgeMessage.swift               Typed decoding of page → native payloads (+ PlayerEvent, ScriptStats)
    WeakScriptMessageHandler.swift    Weak forwarding handler
  Features/
    DiagnosticsStore.swift            Scripts, stats, navigation, content-rule state, log ring buffer, snapshot()
    DiagnosticsView.swift             Hidden diagnostics sheet UI
    QueueStore.swift                  Queue model, JSON persistence, add/advance/move/remove (Phase 5)
    QueueCoordinator.swift            When the queue advances, skips or takes in a detour; no WebKit dependency
    NativeStreamAnswer.swift          Reads YouTube's answer to the native request: a stream or a refusal; no UIKit
    QueueView.swift                   QueuePanelView sheet + QueuePillView capsule (Phase 5)
  Support/
    Log.swift                         os_log categories and script→category mapping
    AppInfo.swift                     Marketing version + build string
    JSLiteral.swift                   Swift strings as JavaScript source
    YouTubeURL.swift                  YouTube host check and video ID of an address
  Scripts/
    page-idle.js  codec-guard.js  adblock.js  background.js  fullscreen.js  ui-cleanup.js  queue-bridge.js
    miniplayer.js
  Resources/
    adblock-rules.json
  Assets.xcassets/
Config/
  Info.plist
scripts/
  build.sh  run-device.sh  test-scripts.sh
  tests/*.test.mjs (adblock, background, codec-guard, fullscreen, ui-cleanup, queue-bridge, miniplayer, …)
  tests/queue/                      Compiles the real queue sources and runs their rules on the Mac
  tests/browser/                    The same for prewarm, miniplayer card, address and stream answer rules
```

## 10. Threading & lifecycle notes

**Covered web views rest (build 60).** `BrowserController.updatePageIdle()` tells each page whether anyone can see it, from the `watchPresentation` `didSet`, `didFinish` and the end of prewarm (a new document always starts awake):

| Screen | Home page | Video page |
| --- | --- | --- |
| Home, video closed or prewarmed | awake | idle |
| Video full screen in the app (web player) | idle | awake |
| Native player full screen (build 89) | idle | idle, except while the page follows to another video |
| Miniplayer | awake | awake |

Only repeating timers rest; taps, media events, observers, ad-block dialogs and the preview-video guard stay live. The video page is woken before `navigate()` runs. While the app is away, player button and chevron placement is skipped and runs once when `enterForeground` finishes.


- `BrowserController` and all WebKit delegate callbacks run on the main actor.
- `ContentRuleStore.compileIfNeeded` may call back on a background queue; hop back to `@MainActor` before touching the web view configuration (the skeleton already does this).
- On `didEnterBackgroundNotification` (Phase 3): activate the audio session, take a `beginBackgroundTask`, call `window.__onlyuBg.resume()` with short retries, end the task when done or when the system expiration handler fires.
- On `willEnterForegroundNotification`: end any pending background task, refresh diagnostics, and optionally re-activate the audio session.

## Native player (build 65; own controls since 66; the default since 68)

`App/NativePlayer.swift` plays one video at a time in an `AVPlayer`, on the watch page or its
miniplayer card. Since build 68 it starts by itself; the button in the video's top row
(`native-player.js`) remains for a video on the web player. Since build 74 every video tries native
first, and the web player takes over by itself, with a message, when native doesn't work. Since build 96
Onlyu's controls stay over the web player's picture then ("The page's picture", below).

- **When it starts** (`Features/NativeStartPolicy.swift`, tested in `scripts/tests/queue`): the
  "Always use native player" setting (on by default), once per opened video, never for Shorts (they
  play in the browse view). A refusal concerns that video only; the next one is tried once too. There
  is no workaround for a bot check, 403 or 429. The page is `held` (paused) from the start, and the
  video begins as soon as its stream is ready, without waiting for the page, which follows
  (`followPage()`, build 91).
- **Where it begins** (`NativeStartPosition`): `t=` in the link; else, if the feed showed the red bar,
  the page's position, waited for 1.5 s at most; else 0. If the page names a later position within the
  first 5 s (15 s with a red bar) and nobody has sought, native jumps there.
- **How long it may take** (`NativeStartLimit`): 14 s for YouTube's answer (below the queue's 15 s skip),
  then 6 s for the stream; a next video keeps 14 s, as it may be off screen. YouTube's stream server can
  sit on a part nobody asked for lately, so an opened video that isn't ready after 2.5 s is opened a
  second time from the same address, without another player request, and the first one ready plays.
- **What shows meanwhile** (`WatchLoadingCoverView`): the 16:9 thumbnail and title at once. The page part
  goes when the page's UI is ready; the thumbnail goes at native's first frame, or when it fails.
  Until the page reports its player, native uses `expectedRect` (full width, 16:9, 48 pt down).
- **When it fails** (build 74; `fail()`): native stops, the page is set to `held` and position and
  speed are kept. Once the app is in front, `presentFailure()` hands the video to the web player
  (`onUseWeb` → `resumeWeb`), shows a message for 4 s and has VoiceOver read it. This covers a failed
  start, a failed next video and a stream that stops midway. For a failed start the hand-over waits
  for the page to say where it is, 1 s at most. A bot check, 403 or 429 and a live stream have their
  own messages. Off screen nothing is started, since iOS may refuse web video there: playback stops,
  and on return the page's data (build 93, below), or else the web player, is at the same spot, paused. A queue
  playing on a locked phone moves on from a video YouTube refuses, twice in a row at most. While `failure` is set the queue probe answers `ready` (or
  `failed` if YouTube says the video is unavailable, which skips it). With the setting off the web
  player carries on at once. The button on the watch page tries native again, with one request.
- **Page process crash:** native starts the video again at its position when the page reloads.
- **Next video** (queue, next/previous, autoplay, or a suggestion tapped under the player): the same
  `AVPlayer` gets the new stream without waiting for the page, which then follows, muted and paused.
  If the stream doesn't come, the page's data stands in, then the web player.
- **Miniplayer:** the player moves from the page's scroll view onto the watch web view itself
  (play/pause, close, tap to expand; the existing drag moves it). The page's card mode isn't used.
- **Request:** one cookie-free `IOS_PRODUCER` call, then its `hlsManifestUrl`. No retries of
  its own, no other client. A request serial drops late answers. The stream address is never logged.
- **Switch:** the web video plays (silently, behind the cover) until the stream is ready, then `handover()` pauses it with
  `__onlyuBg.remotePause()` and reports time, playing state and speed.
- **View:** `NativePlayerSurface` (an `AVPlayerLayer` and its `AVPictureInPictureController`) under
  `NativePlayerOverlay` (SwiftUI controls; UIKit taps, hold and swipes), with `NativeScrubber`
  (a `UIControl`, so dragging doesn't scroll the page). The container sits in the watch web view's
  `scrollView` and scrolls with the page. `NativePlayerModel` holds the shared state.
- **Full screen:** the same container moves into `NativeFullscreenController` (presented over the
  page, so the web view stays in the window), and back. It must leave the old view hierarchy before
  its hosting controller is re-parented, or UIKit throws.
- **Details:** `details(videoId)` supplies chapters, preview sheets, the suggestion and like state
  from the page's own data. Only data about the open video is returned.
- **Controls:** quality is a ceiling (`preferredMaximumResolution`); captions and audio tracks are
  the stream's own media selections, plus YouTube's automatic captions (build 69, below). Autoplay (remembered,
  on by default) moves on 5 s after the end when the queue didn't. Next and previous use
  `remoteNext()` / `remotePrevious()`; past 3 s, previous restarts in place.
- **Menus (build 85):** settings, captions and chapters are pages of one card laid out like the YouTube app's
  (`NativePlayerCard`, `NativePlayerSheetView`), presented over the page without UIKit's animation; the card slides
  itself in and out. A chevron row swaps the page inside it. Rows are system type; the headings are condensed bold
  because YouTube's own typeface can't be shipped. Icons are drawn as paths. The web player's menu is YouTube's own.
- **Quality choices (build 85):** "Higher picture quality" saves 2160 in `onlyu.native.quality` plus
  `onlyu.native.quality.higher`; a video that stops at 1080p plays without a limit, as in Auto. "Data saver" is a 480p
  ceiling for the current video. "Advanced" is the list of heights. The number shown is what plays, so after
  a change it follows only once the video already loaded has run out.
- **Auto-generated captions:** the stream doesn't carry them. Choosing the track makes native ask
  `autoCaptions(id)`, which turns it on in the paused web player, reads the answer to the player's
  own `timedtext` request, and puts the player's setting back. Native draws the lines itself, so
  they don't appear in Picture in Picture or AirPlay. The stream's own tracks come first.
- **Back:** `restore()` tells `movie_player.seekTo` as well as the video element. Moving only the
  element was undone by YouTube as soon as play resumed (seen in the simulator).
- **Ends native mode:** "Use web player" in settings (web resumes, and stays for that video);
  opening another video from browse (the new one starts afresh); closing the video; a failure. With
  the setting off, the next video plays in the web player.
- **Queue:** native reports `playing` and `ended`, and answers the coordinator's probe.
- **While active, loading or handing over:** `BackgroundPlaybackKeeper` skips the pause guard, audio handoff, web resume,
  web lock screen controls, interruption and route handling; `NativePlayer` handles the last two.
  `nativeAudio` messages are ignored. The audio session is exclusive, and restored on exit.
- **Full screen (build 67):** title and channel on top; under the scrubber like, dislike, comments,
  save, more and the next video (the queue's if there is one, else the page's suggestion). Like and
  dislike press the page's own buttons and the icon changes only once the page shows it; if it never
  does, full screen is left so the page's prompt can be seen. Comments, save and more leave full
  screen and open the page's panel (Save is a row of its overflow menu). In landscape a pinch fills
  the screen or fits the picture again.
- **Picture in Picture:** starts by button, or by itself on leaving the app; returning to the app ends it.
- **Lock:** the player is detached from its layer except in Picture in Picture or AirPlay. A native start
  off screen leaves it detached. If native mode ends off screen other than by failing, `takeOverFromNative()` gives the page its background cycle and lock screen controls.

### Updates only where they are seen (build 89)

- The 0.25 s observer runs only on screen with controls, scrubbing, automatic captions or a short inline video. Otherwise the 1 s observer refreshes the model.
- `NativeScrubber` redraws only when an end moves by a pixel.
- `native-audio.js` posts no `sync` while native plays; `native-player.js` measures the player's place only when it is inline.
- `usage <place> Ns loaded=MB …` is logged at each change of place, `format codec=…` once the format is known, `codecs=` with the tracks.

### Quality limits that save power (build 90)

`PlaybackPowerPolicy` is asked once a second while a video plays, and at each change of place (`NativePlayer.updatePower()`).

| When | Normal stream | 1440p/2160p |
|---|---|---|
| Off screen for 30 s, no Picture in Picture or AirPlay | up to 480p | plays on from disk, then gives way as before |
| Card for 15 s | up to 720p | steps down |
| Picture in Picture for 15 s | no limit | steps down |
| Low Power Mode, or `serious` heat until 60 s cooler | no limit (it stops at 1080p) | steps down, unless picked by hand for this video |

- The saved pick stays, and the menu keeps showing it. A step down isn't a drop in `HighResFeedPolicy`.
- `ceiling` is the lower of the pick and the limit, also for the next video of a queue.
- `SoftStretch` remembers what was loaded under a limit. Back on screen and playing, `Move.refresh` loads the same stream again through
  `SeamlessSwitch` shortly before that part. It never breaks the sound: if it fails twice, the soft part plays.

### The page's picture under Onlyu's controls (build 96)

Live videos, copy-protected ones and those where both the stream and the page's data fail still play in YouTube's page,
but with the same controls as every other video. With "Always use native player" off, YouTube's own controls are used.

- `App/PagePlayer.swift` puts `NativePlayerOverlay`, with a clear background, over the page's video. It isn't `NativePlayer`,
  whose `isActive` means that an `AVPlayer` is playing: here `ownsPlayback` is false, so the web player's background, lock
  screen and Picture in Picture code works as before. `PlayerStage` (container, place, card, full screen, menu sheet) and
  `PlayerPage` (calls into the page) are shared by both.
- **Starts** in `resumeWeb`, so after native has given up. **Ends** when native starts, the view closes, or the page doesn't answer.
  When another video opens in the same view the controls stay and native is tried first; in full screen native goes on in full screen.
- **The page side** is state `page` in `native-player.js` (USERSCRIPTS.md §11), which hides YouTube's controls and reports.
- **The page needs the user** (ad, warning, sign-in, error, "Video unavailable"): the controls step aside, touches go through to
  the page, and only the chevron stays.
- **Live:** a red LIVE badge; no scrubber, skip, speed, 2x hold or loop. **All page pictures:** no voice boost, audio tracks,
  AirPlay or pinch. Quality and captions show what the page offers. The rules are in `Features/PlayerFeatures.swift`.
- **Full screen** moves the watch web view into `NativeFullscreenController` and back, which doesn't pause it; the page then fills
  the view by CSS. `layoutWebViews` leaves the web view alone meanwhile, and the page isn't rested, as it draws the picture.
- **The end:** YouTube's own countdown is cancelled. The queue goes first, then Onlyu's autoplay, with YouTube's suggestion.

### The page's data in place of YouTube's stream (build 93, iOS 26.2 or later)

Rules: `NativeStandIn` and `NativeStartLimit`. Source: `NativeHighResPlayback.startStandIn`. No second request is made to YouTube.

- **When:** at once if YouTube refuses the request or can't be reached; after 2.5 s if its stream is late. The first one ready plays.
  Only with the app on screen, where the page is awake. It gets 8 s, then the web player takes over as before.
- **What:** the best the page has up to 1080p, or 720p on a dear or weak network. The playlist names where playback starts
  (`HighResStream.begin`): without it AVPlayer isn't ready until it has the first segment, which a video resumed in the
  middle never gets. 1440p/2160p starts use it too.
- **Either format (build 94):** VP9 and Opus come as WebM and are repackaged. A video without a VP9 version comes as H.264 in MP4; `MP4Parser` passes its
  header and fragments on unchanged. The MP4 header names no file size, so a hash of it (`MP4Parser.key`) ties it to its index.
- **Back to YouTube's stream,** if it was only late: with `SeamlessSwitch` after 8 s, again after 30 s, then once a minute. Off screen, or when
  the page can't keep up, it goes back at once.
- **Refused:** there is no stream to go back to, so up to 5 minutes are kept ahead for when the phone is locked. No AirPlay.
- **Refused with the phone locked:** the queue moves on and keeps the video (`QueueCoordinator.blocked`), and says so on return. The third in a
  row stops it. That one, or a video with nothing after it, starts from the page's data on return, paused. The same
  happens when a refused video runs out of data while locked.

### 1440p and 2160p from the page's data (build 83)

YouTube's stream for native stops at 1080p. On iOS 26.2 or later the quality menu also has what the page itself can load:

`media-tap.js` (copies what the paused page appends) → `WebMRemuxer` or `MP4Parser` → `HighResStream` (fMP4 HLS, segments in a
temporary folder, at most 1.5 GB) → `LoopbackServer` (127.0.0.1, random path) → `AVPlayer`.

- `NativeHighResPlayback` decides when it plays and keeps the page ahead of native. It sends YouTube no request of its
  own. The pick is kept in `onlyu.native.quality`; a video without that height gets the next one down, or Auto.
- `NativeHighResPlayback.registerDecoder()` has to run before any player is made.
- **Changing streams (`SeamlessSwitch`).** Replacing the item in a player is silent until the new one has loaded. So a
  second player loads the new stream at volume 0, starts in step with the first (`setRate(_:time:atHostTime:)`), and the
  volumes cross once the two clocks are within 40 ms. `NativePlayer.adopt` then moves its observers over, and
  `NativePlayerSurface` puts the new picture in front once it is ready. A paused or broken player is swapped directly.
- **Off screen** the page may sleep, so nothing is asked of it. The stream plays on from what is loaded; with 18 s left
  native moves to the normal stream. Paused off screen it moves at once, as iOS may suspend the app and its server. On
  return it loads and moves up again. The audio session isn't touched.
- **Normal stream only:** the stream's own captions, another audio track, AirPlay video, and a `critical` thermal state.

Findings: PLAN.md, "Native 4K test". Steps: TESTING.md §55.

## 11. Failure modes to design for

| Failure | Detection | Fallback |
| --- | --- | --- |
| YouTube renames an ad field | Ads reappear; prune counters stop rising | Update key table in `adblock.js`, ship new build |
| Enforcement modal appears | `.ytd-enforcement-message-view-model` detected; log event | Dismiss and continue; if playback is blocked, reload page with prune already active |
| Server-stitched ad in stream | `serverStitchedAd` marker in player response (Phase 2 diagnostics) | Cannot remove; let it play and log |
| Background resume rejected by page | No `playing` event after `resume()` | Retry once more; otherwise leave paused, show nothing |
| PiP exits immediately | `leavepictureinpicture` right after start | Keep fullscreen player open; document as known YouTube behaviour |
| Google login refused | Login page shows "browser not secure" | No workaround in-app; sign in via a different path or retry later; record in diagnostics |
| Content rule compile error | `compileContentRuleList` returns error | Continue without rules; JS pruning still works |
| Script resource missing from bundle | `ScriptLoader` logs missing name | Continue with remaining scripts |

## Buffering (build 86)

- **YouTube's own stream (up to 1080p):** `NativePlayer.setBufferGoal()` asks for 60 s ahead once the video plays, on Wi-Fi or
  cable that is neither in Low Data Mode nor a hotspot (`NetworkMonitor.State.isGenerous`). Elsewhere, and until it plays, iOS
  decides. It follows network changes.
- **1440p/2160p:** the page is kept 90 s ahead on such a network, else 45 s. That stream has one quality, so
  `Features/HighResFeedPolicy.swift` (tested in `scripts/tests/queue`) says when it gives way to the normal stream: under 12 s and
  shrinking, under 6 s, or stalled for 2 s, all times the speed. Not within 8 s of a seek, nor when the rest is loaded. The page
  also gets 45 s at most to load enough to begin, so it can't take the network from the normal stream for long.
- **Going up again:** after 30 s, with 20 s loaded in the normal stream and 25 s on disk, one height lower if there is one. A second
  time ends it for that video, with a message. The saved pick stays; picking a quality again starts afresh.
- `runMove` replaces the stream directly when playback has been stuck for 1.5 s: the hidden switch can't line up with it.
- **`Features/PlaybackStallLog.swift`** keeps the last 100 waits in Application Support: stream, heights, network, `AVPlayer`'s
  reason, seconds loaded and on disk, bitrates and length. `stall` is buffering in mid-playback; `start` and `seek` are kept from
  2 s. No video IDs. It is in Diagnostics and Copy diagnostics as "Native waits".

Why: RESEARCH.md §9.

## Native request log (build 73)

`Features/WatchHistory.swift` measures what native really played (seeks are noticed from the clock) and
`NativePlayer` hands it to the page's `report()` at 10, 20 and 30 s, then every 40 s, and on pause, end,
leaving the app, changing video and closing. The page sends it to YouTube's history; no cookie leaves WebKit.

`Features/NativeRequestLog.swift` keeps the last 100 native stream requests in Application Support:
date, trigger (auto, tap, next, retry), network, address family, a short hash of the IPv6 network and
address, protocol, VPN/proxy/reused flags, result, HTTP code, YouTube status and duration. It holds no
video IDs, titles, URLs or addresses. `NativePlayer` fills it from `URLSessionTaskMetrics`;
`Support/NetworkMonitor.swift` supplies the network. Copy diagnostics includes its summary.

**What the logs showed (build 73).** YouTube refused three requests with the bot check, all sent over
IPv6, on home Wi-Fi and on cellular. One request over IPv4, through a VPN, worked. So the address
YouTube sees matters, probably together with the native request's unproven identity. The web player
loaded formats for a blocked video at the same moment.

**What the logs showed (build 74).** One video, same phone and Wi-Fi: it played natively with a VPN on
(IPv4) and was refused with the bot check with the VPN off (IPv6, an address that had been refused
before). So the video is not the cause. Turning the VPN off changed both the address family and the
address, so it still isn't proven whether the cause is IPv6 itself or those addresses. The watch page
logged `hls=0` for that video while the native request got a stream: the page's own stream can't be
reused on this evidence (one video sampled). There is no workaround
for the check; the web player takes over (build 74). `native-audio.js` v0.2.11 logs `hls=0/1` on its
`page formats` line: whether the page was offered its own stream (logging only).

## Voice boost (build 86)

"Voice boost" in the menu under More, off by default, kept for later videos, hidden before iOS 27. `VoiceBoost.mix(on:)` gives an
`AVAudioMix` whose tap runs `AUSoundIsolation` (75% voice, so the background stays, quieter), `AUDynamicsProcessor` and
`AUPeakLimiter`. The sound is 84 ms late while it is on.

- An item only has a mix for voice boost (build 88). `NativePlayer.makeItem` gives it one from the start when the setting is on.
  Turned on later, `updateMix` adds it, which loses about 0.25 s of sound. Turned off, it stays and passes the sound on unchanged.
- In Picture in Picture at any speed but 1x the mix is removed, and comes back after: with it, sound and picture drifted apart
  while the window was pushed to the side (docs/VOICE_BOOST.md). Each change loses about 0.25 s of sound.
- With a mix, a volume is heard about 0.3 s after it is set. `SeamlessSwitch` therefore crosses over 0.4 s and waits 0.5 s more.
- The playback log line ends with `voice=` and the tap's state. `calls=0` means iOS never called it.
