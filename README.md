# Onlyu

A personal-use iPhone app for watching YouTube **without ads**, with **background playback**, **Picture-in-Picture**, a **queue**, and **Google sign-in**.

Onlyu does not rebuild YouTube. It wraps YouTube's own mobile web client (`m.youtube.com`) in a `WKWebView` and adds a thin native Swift shell plus a handful of injected scripts. That keeps 100% of the browsing, feed, search, comments, playlists and sign-in UI as YouTube's own, and leaves streaming (SABR, PoToken, etc.) to YouTube's own web player.

> Personal project. Built and installed on one iPhone with a free Apple Personal Team. Not for App Store distribution.

## Status

| Phase | What | State |
| --- | --- | --- |
| 0 | Workspace, docs, compiling skeleton | ✅ done |
| 1 | Browser shell & sign-in | ✅ done (v0.2.0, confirmed on device) |
| 2 | Ad blocking | ✅ done (v0.3.1, confirmed on device; header below status bar) |
| 3 | Background play | ✅ lock-screen fallback fixed in `background.js` v0.4.9 (build 33) — stall watchdog for ghost-playing (`paused=false` with frozen clock); confirmed working by the user on device (2026-12-20). Native AVPlayer handoff (build 38, `native-audio.js` v0.2.2-spike, `background.js` v0.5.1 — device-confirmed 2026-12-21: no-candidate lock now falls back/rolls back instead of pausing forever): the page yields (mutes/pauses) the web video and reports its exact clock before native unmutes; native upgrades to a non-mixable exclusive session only right before unmute (re-asserted every 500 ms tick against WebKit resetting the shared session) so it owns lock-screen Now Playing + remote commands — verified on device 2026-12-20 (build 37: `tcs=playing`, playerT advancing under lock); a handoff watchdog checks real AVPlayer progression and aborts to the web fallback if native isn't playing; a lock that races AVPlayer preparation latches the leave, queues the page yield until `readyToPlay`, and aborts back to the web path on timeout/failure |
| 4 | Fullscreen & Picture-in-Picture | 🟡 v0.5.3 installed on the iPhone — fullscreen PiP confirmed; standard-player PiP button now measures its rect and shifts any overlapping left-hand control (the autoplay toggle) left with CSS `translate` so autoplay — PiP — CC stay clearly spaced; verification pending |
| 5 | Queue & sleep timer | 🟡 v0.6.0 (build 20) installed — queue core done: "Play next in queue" / "Play last in queue" at the top of YouTube's three-dot video menu (Shorts ignored), native queue panel + pill, drag reorder/remove, tap-to-play, auto-advance, repeat/shuffle, persistence; sleep timer still to come |
| 6 | Hardening & diagnostics | ⬜ |
| NV | Native AVPlayer video (Approach A: hybrid) | ❌ **Phase 0 no-go (2026-12-21)** — native player/overlay mechanics validated with a bundled local clip (Test L/L2), but YouTube stream acquisition is blocked: page response is SABR-only for adaptive formats, the only direct muxed URL (itag 18, 360p) returns 403 even with page cookies and from inside the page, and 11/11 alternate InnerTube clients are rejected (bot check/PoToken). Web player stays primary; `NativeVideoSpike.swift` + `native-video.js` left **dormant** behind `ONLYU_NATIVE_VIDEO_SPIKE=1` (diagnostics section hidden by default). See `docs/PLAN.md` Phase 0 results |
| 6a | Playback smoothness / >1080p | ✅ v0.8.0 (build 22) — VP9 handed back to WebKit (hardware-decoded up to 4K60 on the iPhone 14 Pro), AV1 stays hardware-only; 2K/4K confirmed smooth on device (2026-12-20) |
| 6b | Miniplayer (chevron) | ✅ v0.9.9 (build 32) + `miniplayer.js` v0.6.1 confirmed on device; `miniplayer.js` v0.7.2 paused-video entry confirmed on device (2026-12-20); `miniplayer.js` v0.7.3–v0.7.5 watch player + watch-next chips row scroll away in full-screen watch confirmed on device (2026-12-21) — **Stage 2 dual-webview shell**: browse/home stays mounted and untouched; videos open in a separate watch web view full-screen; the chevron shrinks that watch web view itself into the bottom-right card over home (no navigation, playback untouched); tapping the card body grows the same watch view back in place via a window-capture tap detector that leaves autoplay/CC/gear/pause/play/close/menu taps untouched; close/back reveals home exactly as left. Top-row controls (chevron, CC, settings, autoplay, PiP) live in a portal inside the player overlay above YouTube's touch surface (`TESTING.md` §8, `PLAN.md` lessons) |

**v0.8.0 (build 22, verified on the iPhone 2026-12-20):** restores 2K/4K and playback is smooth. The v0.7.0 hardware-decode policy was built on a premise that no longer holds: `VTRegisterSupplementalVideoDecoderIfAvailable` became public in iOS 26.2 and WebKit's GPU process calls it, so a normal `WKWebView` on the iPhone 14 Pro hardware-decodes VP9 up to 4K60 (`powerEfficient` in `mediaCapabilities`). Requiring hardware decode for VP9 — and hiding it in `codec-guard.js` — was what pinned every video to H.264 1080p. Now only AV1 is required to be hardware (A17 Pro+), VP9 is left to WebKit, and the browser shows `vp09` again. `codec-guard.js` v0.2.0 only keeps software 10-bit VP9 out.

**v0.7.0 (build 21):** codec guard + private hardware-decode policy and injected-script hot-path throttling; harnesses green. Its VP9 requirement — and the resulting 1080p cap — is superseded by v0.8.0.

## How it works

```
Browse WKWebView (home/search, stays put)   Watch WKWebView (created on demand for a video)
   │  same injected scripts in both: codec-guard, adblock, background, fullscreen,
   │  ui-cleanup, queue-bridge, miniplayer.js, watch-router.js
   │  JS ⇄ Swift bridge (window.webkit.messageHandlers.onlyu)
   ▼
Thin native shell  ──  root container with both web views: watch view full-screen or animated to
                       the miniplayer card frame; audio session, background task, queue store,
                       fullscreen/PiP hand-off to iOS's own video player
```

**v0.9.9 (build 38, native handoff confirmation + rollback; `native-audio.js` v0.2.2-spike, `background.js` v0.5.1):** fixes the lock-screen pause when a playing video has no native audio candidate (SABR-only response + all alternate clients rejected). Previously a player response with no direct URL still counted as a "candidate", so on leave the page paused + muted the web video and posted `handoffStart`; native ignored it on the video-ID mismatch, never marked the page yielded, and so never sent `handoffReturn`. `background.js` ignored every pause/resume because the handoff claimed to be active, and returning to the app left the video paused and muted. Build 38: the page tracks the ID of the candidate it actually posted (and native's prepared video ID) and never yields without one; `handoffStart` is a confirmed transaction — native explicitly accepts or rejects it (no silent mismatch return), the page rolls back mute/pause on rejection or a 700 ms ack timeout, native never unmutes without the page yield, SPA video changes invalidate the stale native candidate, and foreground return rolls back any unreturned yield. `background.js` unwinds the handoff before its final foreground resume decision. **Device-confirmed 2026-12-21 by the user on build 38:** the unmute → let play → lock flow that previously paused completely now works, and the no-candidate path no longer suppresses the web fallback.

**v0.9.9 (build 37, native handoff watchdog + session fix):** build 36's log showed the exclusive session was granted and the handoff unmuted at `playerT=2.75 delta=0ms`, yet at unlock `handoff ENTER playerT=2.75` — the AVPlayer had not advanced at all (the whole 370 s audio was already downloaded, so it wasn't buffering). Build 36's `activateExclusive()` deactivated/reactivated the active session before the seek, and WebKit can also reset/deactivate the shared session on backgrounding; nothing checked real playback. Build 37: `PlaybackAudioSession.activateExclusive()` no longer deactivates an active session (it changes category in place, and if the system refuses falls back to the old sequence); it is now called only in `unmuteAfterHandoffSeek` right before unmuting, and re-asserted every 500 ms tick (plus `activate()` re-asserts exclusive, and media-services reset/route changes are logged and re-asserted). The refresh tick logs `handoff tick [statusSnapshot] session=...` (tcs/wait/rate/playerT/loaded) on state change or every 1 s, and a watchdog aborts to the web fallback (`returnToMixableActive`, `setPrepared(false)`, `handoffReturn`) if the native player doesn't advance for 2 s while it should be playing, re-kicking playback when `tcs != playing`. Foreground muted sync seeks are less frequent (1.5 s drift, 0.25 s tolerance) so the native player isn't constantly restarting its pipeline right up to lock. **Device-confirmed 2026-12-20 (user: "Awesome job that seemed to work"):** the build 37 log shows `handoff LEAVE unmuted ... tcs=playing sessionOK=1`, exclusive session `live=exclusive` on every 500 ms tick, `playerT` advancing under lock (`1.86 → 1.95 → 2.57 → 3.62 → 4.67`), and unlock `handoff ENTER playerT=4.99` with the web video resumed at 4.99. Lock-screen pause/play/scrub from the lock screen has not been separately exercised in a log yet (no `remote …` lines in this run).

**v0.9.9 (build 36, lock-screen Now Playing fix):** the handoff succeeded (`handoff LEAVE unmuted ... delta=-1ms nowPlaying=1`) but the lock screen showed no controls because the app's audio session used `.mixWithOthers`, which makes iOS treat it as a secondary audio app ineligible to own Now Playing. `PlaybackAudioSession` now has two modes: the baseline mixable session for foreground / web-fallback locks, and an **exclusive non-mixable** `.playback/.moviePlayback` session (`activateExclusive()`) activated from `NativeAudioHandoff.beginHandoff` only after the page has muted + paused the web video. `returnToMixableActive()` restores the background fallback on abort/skip/end, and `BackgroundPlaybackKeeper.didBecomeActive` calls `restoreForeground()` (deactivate + mixable, inactive) before WebKit resumes. `UIApplication.shared.beginReceivingRemoteControlEvents()` is called before installing remote commands, the 500 ms Now Playing refresh also re-registers our own remote-command targets (WKWebView can wipe them when its video pauses), and `publishNowPlayingInfo` logs `now playing: published title=... state=playing session=...` on state changes. Device verification pending.

**v0.9.9 (build 35, `native-audio.js` v0.2.1-spike, `background.js` v0.5.0):** fixes the lock-race where audio went silent because `willResignActive` ran before `AVPlayerItem` reached `.readyToPlay`. `NativeAudioHandoff` now always latches the leave (`leftForeground`, `wasPlayingAtLeave`), queues a page `handoffStart` that arrives before readiness, and starts the handoff from `markPrepared` while backgrounded; a 1.8 s not-ready timeout (or player failure) aborts via `handoffReturn` + `setPrepared(false)` so the old web path takes back over. `__onlyuHandoff.active()` now means the handoff actually owns/yields audio (`handoffActive`), not merely "native prepared"; `handoffReturn` without a page yield is a no-op; `background.js` keeps its heal timer alive during a handoff (healTick returns early while active) so an aborted handoff still recovers the web video. Sync is ignored for the whole left-foreground session so the muted native player can't be steered in the background. Device verification pending.

**v0.9.9 (build 34, `native-audio.js` v0.2.0-spike):** fixes the native handoff's two lock-screen defects. The page now pauses + mutes the web `<video>` on `onLeaveForeground` and posts `handoffStart` with its exact `currentTime` (or `handoffSkip` when not playing); `NativeAudioHandoff` waits for that, zero-tolerance seeks its muted AVPlayer to that clock, then unmutes — both streams are never audible together (previously WebKit kept playing up to ~1.5 s, ~0.5 s behind the native audio, until the OS pause landed). While in handoff, the native player publishes `MPNowPlayingInfoCenter` metadata (title/channel/duration/elapsed/rate) with a 500 ms reassert against WebKit, and installs `MPRemoteCommandCenter` play/pause/toggle/seek handlers driving the native player; `didBecomeActive` clears them and hands back to the web video. Diagnostics script `native-audio` version is now `0.2.0-spike`. Device verification pending.

**v0.9.9 (build 33, `background.js` v0.4.9 — ✅ confirmed working on device 2026-12-20):** fixes lock-screen "ghost playing" after a miniplayer expand → lock flow. With the native AVPlayer handoff not prepared, the single 1445 ms system pause was undone by the pause net (`play() resolved; paused=false`), then WebKit's media clock froze while `video.paused` stayed false and no further pause event arrived — later resume attempts skipped as `skip:not-paused` and the lock-screen Now Playing scrubber extrapolated progress. The 250 ms self-heal interval is now also a stall watchdog: if `currentTime` stays frozen for 900 ms while the element reports playing, it logs `stalled: video reports playing … pause+play kick` and recovers with `pause()` + `play()` every ~900 ms for up to 8 s (real user pauses still flip `paused=true` and stay respected); if playback never recovers it pauses the element so Now Playing matches reality. Harness extended; device-confirmed by the user.

**`miniplayer.js` v0.7.3–v0.7.5 (scroll-away watch page — ✅ confirmed working on device 2026-12-21, user: "Awesome job that worked"):** in the full-screen watch view the video player, its top controls, and the “All / From channel / Related / For you” chips row now scroll out of view with the title and comments instead of staying pinned over the page. v0.7.3 restored YouTube's in-flow base geometry for the body-level `#player-container-id.sticky-player` (absolute, 48 px header offset, inline scroll geometry neutralised); v0.7.5 made the outer `ytm-related-chip-cloud-renderer` static/visible at `height: auto` and neutralised `.related-chips-slot-wrapper` transforms after v0.7.4's inner-chip-bar selector missed. Both rules are excluded in the miniplayer card and Shorts. See `docs/ARCHITECTURE.md` “Unpinning watch-page chrome” and `docs/USERSCRIPTS.md` §6.

**`miniplayer.js` v0.7.2 (script update — ✅ confirmed working on device 2026-12-20):** the chevron now also enters the miniplayer on a paused video. The paused video stays paused at the same frame, the card shows its Play button, and tapping it resumes playback directly inside the card using the existing controls. Ended, cued and unstarted players are still refused. No native changes; harness §3 + §3b cover it. Confirmed on device by the user.

**v0.9.9 (build 32, Stage 2 dual-webview miniplayer — confirmed on device 2026-12-20):** browse and watch now live in two `WKWebView`s — home stays mounted and untouched; tapping a video opens a watch web view full-screen over it; the chevron shrinks that watch web view itself into the bottom-right card (no navigation, playback untouched); tapping the card grows the same watch view back in place; close/back reveals home exactly as you left it (`miniplayer.js` v0.6.1, new `watch-router.js`). `miniplayer.js` v0.6.1 (build 32 script update, confirmed on device): card-body tap-to-expand now uses a window-capture tap detector (the old overlay div sat below YouTube's overlay touch surface) and explicitly excludes autoplay/CC/gear/pause/play/close and open-menu taps, which keep working untouched. The single-webview Stage 1 attempts (v0.9.5–v0.9.8) are kept below as history: they proved YouTube's SPA destroys the watch player when navigating home. **v0.9.8 (build 31, Stage 1 miniplayer fix 3):** `miniplayer.js` v0.5.3 — card stays visible on home (forced display/visibility/opacity sheet + inline), card owns its snapshotted container/player/video nodes so a home feed preview cannot hijack it, and a throttled `card home:` diagnostics line reports computed visibility, rect, tracked player, video id and hit-test whenever the card is on a browse page. **v0.9.7 (build 30, Stage 1 miniplayer fix 2):** `miniplayer.js` v0.5.2 — route tracking runs even while browsing (window + document nav listeners, always-on sweep), so home→watch is no longer mistaken for a new video and the card no longer closes itself; minimizing uses `history.back()` when the browse page is one step back (including home) with an improved in-app Home control fallback (pivot-bar/tab/title/aria) and diagnostics when none matches. **v0.9.6 (build 29, Stage 1 miniplayer fix):** `miniplayer.js` v0.5.1 — build 28's synthetic body anchor to `/` hard-loaded home (card lost); home returns now click YouTube's own in-app Home link (SPA, player survives), other browse pages use `history.back()` with in-app Home fallback, and a `sessionStorage` marker logs any reload during an active card. **v0.9.5 (build 28, Stage 1 miniplayer):** `miniplayer.js` v0.5.0 — card widened to `min(58vw, 300px)` (`min(34vw, 280px)` landscape); minimizing brings back the browse page the video was opened from (home/search/channel, or `/`) underneath the still-playing card without a reload (`history.back()` when the watch page was pushed from it, SPA navigation otherwise) and restores its scroll position; tapping the card keeps it playing until the watch page lands, then the same embedded player expands in place; `state.videoId` follows auto-advance. **v0.9.4 (build 27, confirmed on device):** top-controls portal inside `#player-control-overlay > .player-controls-content` (above YouTube's `player-controls-background` tap surface) hosting CC, settings, autoplay, PiP and the chevron — tapping chevron / CC / settings / autoplay / PiP each runs its own action and the video scrub bar stays away; the video itself still shows the scrub bar. **v0.9.3 (build 26):** miniplayer via the top-left chevron; shared top-controls layer pins chevron, CC, settings, autoplay and PiP over the video in the embedded player. **v0.9.2 (build 25):** miniplayer via the top-left chevron. Tapping the chevron on a playing video shrinks it into a card at the bottom-right (YouTube's body-level player pinned by `miniplayer.js`, with app-style pause/play, close and tap-to-expand controls) while YouTube's feeds, search and subscriptions stay usable. The swipe gesture was removed in v0.9.2. The iOS YouTube app's miniplayer is native UIKit; this is the web equivalent, built without touching the video stream.

The reasoning behind this design is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/RESEARCH.md](docs/RESEARCH.md).

## Docs

| Doc | What is in it |
| --- | --- |
| [docs/PLAN.md](docs/PLAN.md) | Goal, decisions, phases with tasks and acceptance criteria, risks, maintenance |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, file map, script loading, JS⇄Swift bridge protocol, data model |
| [docs/USERSCRIPTS.md](docs/USERSCRIPTS.md) | Spec for each injected script: hooks, fields pruned, selectors, bridge events, failure modes (incl. §6 the miniplayer) |
| [docs/RESEARCH.md](docs/RESEARCH.md) | What Video Lite and ProTube do to get ad-free YouTube, the evidence, and the implications for Onlyu |
| [docs/SETUP.md](docs/SETUP.md) | Xcode signing with the personal team, running on the iPhone, free-team expiry, debugging with Web Inspector |
| [docs/TESTING.md](docs/TESTING.md) | Manual acceptance test checklist for ads, background play, PiP, queue, sign-in |

Open the hidden diagnostics sheet at any time with a **three-finger double tap** anywhere on the page (see [docs/SETUP.md](docs/SETUP.md#hidden-diagnostics-sheet)). It lists installed script versions, content-rule state, current URL and recent bridge logs, and has Reload and Copy diagnostics buttons.

## Quickstart

Requirements: macOS with Xcode 27+, the paired iPhone with Developer Mode enabled, and the Apple ID signed in to Xcode (Personal Team `ZF7B8XHJ8P`).

```bash
# compile check, no signing
scripts/build.sh

# syntax-check injected scripts + all script harnesses (Node 18+)
scripts/test-scripts.sh

# build + install + launch on the paired iPhone
scripts/run-device.sh
```

Or open `Onlyu.xcodeproj` in Xcode, pick the **Onlyu** scheme and the iPhone, and press Run. Details in [docs/SETUP.md](docs/SETUP.md).

## Repository layout

```
Onlyu.xcodeproj/           Xcode project (synchronized-folder project, shared scheme)
Onlyu/
  App/                     App entry point, audio session, BrowserModel, root view
  Web/                     WKWebView configuration, script loader, content-rule loader, browser controller
  Bridge/                  Typed bridge messages + weak script-message handler
  Features/                Diagnostics store/view, QueueStore + QueueView (queue panel/pill); SleepTimer to come
  Support/                 os_log categories, app version info
  Scripts/                 Injected user scripts (bundled resources)
  Resources/               Content-blocker rules (adblock-rules.json)
  Assets.xcassets/         App icon and accent colour
Config/Info.plist          Partial plist merged with generated keys (UIBackgroundModes, etc.)
scripts/                   build.sh, run-device.sh, test-scripts.sh, tests/*.test.mjs (adblock, background, codec-guard, fullscreen, ui-cleanup, queue-bridge)
docs/                      Plan and design documents
```

## Ground rules (from the plan)

- **No remote code.** All injected JavaScript ships inside the app bundle. Remote *data* (selector lists, rule sets) is acceptable later; remotely downloaded executable JS is not.
- **No custom player as the primary engine.** Playback stays in YouTube's web player; the only native player is iOS's own fullscreen player, which the web `<video>` hands off to for PiP/AirPlay.
- **No YouTube branding or "ad-free" promises** in bundle display name, metadata, or user-facing marketing (keeps the "generic browser" posture the working apps use; relevant if this ever leaves the phone).
- **Keep scripts small, isolated, and versioned** so one broken module cannot take playback down.
