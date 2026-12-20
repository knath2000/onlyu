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
| 3 | Background play | 🟡 v0.4.10 installed on the iPhone — background task now held ~28 s so background audio is established (fixes silent playback after swipe-up); Dynamic Island pause/return state unchanged; verification pending |
| 4 | Fullscreen & Picture-in-Picture | 🟡 v0.5.3 installed on the iPhone — fullscreen PiP confirmed; standard-player PiP button now measures its rect and shifts any overlapping left-hand control (the autoplay toggle) left with CSS `translate` so autoplay — PiP — CC stay clearly spaced; verification pending |
| 5 | Queue & sleep timer | 🟡 v0.6.0 (build 20) installed — queue core done: "Play next in queue" / "Play last in queue" at the top of YouTube's three-dot video menu (Shorts ignored), native queue panel + pill, drag reorder/remove, tap-to-play, auto-advance, repeat/shuffle, persistence; sleep timer still to come |
| 6 | Hardening & diagnostics | ⬜ |
| 6a | Playback smoothness / >1080p | ✅ v0.8.0 (build 22) — VP9 handed back to WebKit (hardware-decoded up to 4K60 on the iPhone 14 Pro), AV1 stays hardware-only; 2K/4K confirmed smooth on device (2026-12-20) |
| 6b | Miniplayer (chevron) | ✅ v0.9.4 (build 27) confirmed on device — tap the small chevron at the top-left of the video to shrink it into a floating card with app-style pause/play and close controls above the tab bar; the swipe gesture was removed; the top-row controls (chevron, CC, settings, autoplay, PiP) live in a portal inside the player overlay above YouTube's touch surface, so each tap runs its own action with no scrub bar (`TESTING.md` §8) |

**v0.8.0 (build 22, verified on the iPhone 2026-12-20):** restores 2K/4K and playback is smooth. The v0.7.0 hardware-decode policy was built on a premise that no longer holds: `VTRegisterSupplementalVideoDecoderIfAvailable` became public in iOS 26.2 and WebKit's GPU process calls it, so a normal `WKWebView` on the iPhone 14 Pro hardware-decodes VP9 up to 4K60 (`powerEfficient` in `mediaCapabilities`). Requiring hardware decode for VP9 — and hiding it in `codec-guard.js` — was what pinned every video to H.264 1080p. Now only AV1 is required to be hardware (A17 Pro+), VP9 is left to WebKit, and the browser shows `vp09` again. `codec-guard.js` v0.2.0 only keeps software 10-bit VP9 out.

**v0.7.0 (build 21):** codec guard + private hardware-decode policy and injected-script hot-path throttling; harnesses green. Its VP9 requirement — and the resulting 1080p cap — is superseded by v0.8.0.

## How it works

```
WKWebView (m.youtube.com)  ──  codec-guard.js, adblock.js, background.js, fullscreen.js,
        │                       ui-cleanup.js, queue-bridge.js, miniplayer.js
        │  JS ⇄ Swift bridge (window.webkit.messageHandlers.onlyu)
        ▼
Thin native shell  ──  audio session, background task, queue store, sleep timer,
                       fullscreen/PiP hand-off to iOS's own video player
```

**v0.9.4 (build 27, confirmed on device):** top-controls portal inside `#player-control-overlay > .player-controls-content` (above YouTube's `player-controls-background` tap surface) hosting CC, settings, autoplay, PiP and the chevron — tapping chevron / CC / settings / autoplay / PiP each runs its own action and the video scrub bar stays away; the video itself still shows the scrub bar. **v0.9.3 (build 26):** miniplayer via the top-left chevron; shared top-controls layer pins chevron, CC, settings, autoplay and PiP over the video in the embedded player. **v0.9.2 (build 25):** miniplayer via the top-left chevron. Tapping the chevron on a playing video shrinks it into a card at the bottom-right (YouTube's body-level player pinned by `miniplayer.js`, with app-style pause/play, close and tap-to-expand controls) while YouTube's feeds, search and subscriptions stay usable. The swipe gesture was removed in v0.9.2. The iOS YouTube app's miniplayer is native UIKit; this is the web equivalent, built without touching the video stream.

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
