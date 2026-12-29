# Research: how ad-free YouTube apps work on iOS

Investigation date: 2026-12-19. Both apps are closed source; nothing here comes from decompiling an IPA. The findings are pieced together from App Store metadata and version histories, ~250 recent reviews of each app via Apple's review feed, the developers' own websites, Reddit threads, and open-source projects that implement the same techniques.

## 1. The two apps that prompted this

| | **Video Lite** (`id1598997500`) | **ProTube: Video Browser** (`id6748081431`) |
| --- | --- | --- |
| Developer | Video Lite, Inc. (Ontario, Canada) | Supermoon Platforms LLC |
| On the store since | 2021-12-08 | 2025-07-28 |
| Current version | 6.30.000 (113 MB, iOS 15+) | 1.5.4 (65 MB, iOS 16.4+) |
| Store description | "an all-in-one browser for video websites" — Chromecast, PiP, dark mode, sleep timer | Near-identical template — AirPlay, dark mode, sleep timer |
| Age rating | 16+/17+ with **Unrestricted Web Access** | 17+ with **Unrestricted Web Access** |
| Own monetisation | Intro ads + "Remove Ads" subscription | Intro ads + "Premium" subscription |

Neither description mentions YouTube, ad-blocking, background play, or PiP in its current text, even though those are the reasons users install them. The generic-browser framing plus the unrestricted-web rating is how these apps pass App Review.

### What users report

- *"It's basically a modified browser that lets you play videos in the background or with screen off."* (r/shortcuts)
- *"It is still YouTube web with an adblocker."* / *"You're a wrapper around YouTube with an adblocker."* (r/ios, ProTube reviews)
- *"It's effectively an internet browser but uses optimized formats to browse and view videos."* (Video Lite review)
- *"Easy to upload my account"* — sign in to Google inside the embedded web view.
- *"No starting ads. No midroll ads."* / *"an option to get rid of YT Shorts."* (ProTube reviews)
- Video Lite reviews repeatedly refer to a **"Regular player"** and an **"Enhanced Player"**, and to a fullscreen button that asks "fullscreen or PiP?". Fullscreen *"goes to the iOS video player"*.

### The two playback engines

- **Regular player** = YouTube's own web player inside the web view, with scripts injected. Reliable, but background play relies on hacks and fullscreen hands off to iOS's player.
- **Enhanced Player** = Video Lite's own player that auto-detects a video on any website, uses custom controls, lowers battery use, and gives smoother background/PiP. It kept breaking against YouTube changes: *"ever since YT changed things and made it impossible for the Enhanced Player to work"*, *"disabled because it didn't work properly with YouTube"*. Symptoms users describe (audio missing after seeking, YouTube's *"Video paused, still watching?"* prompt, huge captions in fullscreen) match a custom player fighting YouTube's stream changes.
- ProTube's version history shows PiP and background play being added, removed, and re-added across 1.2–1.5, and its current features were trimmed back to the web-player subset. One review summarises the fallback state: *"no more than a browser with an ad blocker."*

## 2. How the web-based approach blocks ads

YouTube's web player fetches a **player response** from an internal API (`youtubei/v1/player`), also inlined in the page as `ytInitialPlayerResponse`. The player reads its ad breaks from that JSON. A script injected before YouTube's code can wrap `fetch`, `XMLHttpRequest`, `JSON.parse`, and the `ytInitialPlayerResponse` property setter, then remove ad fields before the player sees them. The production-grade open-source userscript [`SysAdminDoc/YoutubeAdblock`](https://github.com/SysAdminDoc/YoutubeAdblock) prunes exactly these keys:

```
adPlacements
playerAds
adSlots
adBreakHeartbeatParams
playerResponse.auxiliaryUi.messageRenderers.upsellDialogRenderer   (anti-adblock upsell)
```

plus the same fields nested under `ytInitialPlayerResponse`, and feed/search ad renderers in `ytInitialData`. Layered on top:

1. **Network rules** — a content-blocker list (`WKContentRuleList` in a WKWebView) blocks `doubleclick.net`, `googlesyndication.com`, `googleadservices.com`, `youtube.com/pagead/…`, `/api/stats/ads`, etc.
2. **DOM/CSS cleanup** — hide ad containers, promoted/sparkle cards, companion banners, Shorts shelves, the "Open in YouTube" banners.
3. **Anti-adblock enforcement** — dismiss YouTube's `ytd-enforcement-message-view-model` ("Ad blockers violate YouTube's Terms of Service") and the "Experiencing interruptions?" prompts.

### What is breaking this (2025–2026)

- **SABR** — the player negotiates a `serverAbrStreamingUrl` and streams via UMP instead of handing out plain progressive `googlevideo.com` URLs. Any app that extracts a direct stream URL for its own player has to reimplement this.
- **PoToken** — requests increasingly need a proof-of-origin token tied to the client.
- **SSAI / SSAP** — ads stitched into the media stream server-side. As the open-source blocker says: *"JSON pruning cannot remove ads already stitched into the media stream."* It now detects `serverStitchedAd` and reports the limitation.

**Implication for Onlyu:** JSON pruning against the web player still works today and survives SABR/PoToken because YouTube's own player does the streaming. The custom "Enhanced Player" is the part that keeps dying. Do not make a custom player the primary engine.

## 3. Background play

YouTube's web player pauses itself when the page becomes hidden, and iOS suspends a web view in the background. The working recipe, visible in the open-source [`Arthurdotself/Youtube-no-ads`](https://github.com/Arthurdotself/Youtube-no-ads):

1. `AVAudioSession.setCategory(.playback)` + `setActive(true)`, and `UIBackgroundModes = [audio]` in Info.plist, so WebKit keeps media audio alive in the background.
2. A `documentStart` script that:
   - redefines `Document.prototype.hidden`, `webkitHidden`, `visibilityState`, `hasFocus()`
   - swallows `visibilitychange`, `webkitvisibilitychange`, `pagehide`, `blur` in the capture phase
   - on `pause`, if the app was just hidden (<2 s), calls `video.play()` again
3. On `didEnterBackgroundNotification`, native starts a `beginBackgroundTask` and calls a JS resume function a few times as a safety net.

This matches a Stack Overflow observation that Video Lite *"seemingly gets paused for a few hundred milliseconds and then resumes automatically"* when backgrounded. The *"Video paused, still watching?"* prompts in reviews are YouTube's own idle check firing inside this setup; they need to be auto-dismissed.

## 4. Picture-in-Picture

- **WebKit PiP from the web `<video>`** — with `allowsPictureInPictureMediaPlayback = true`, a `.playback` audio session, and video presented in iOS's native fullscreen player (`video.webkitEnterFullscreen()`), the system player's PiP button works. YouTube hides/blocks its own PiP button for non-Premium, so the fullscreen entry point has to be restored by script.
- **Own `AVPlayer` + `AVPictureInPictureController`** — what an "enhanced player" uses. More control, more fragile (needs a playable stream URL).
- **Video-call PiP** (`AVPictureInPictureVideoCallViewController`) — can display arbitrary content in a PiP window, but is intended for calls; not chosen.

## 5. Queue, quality, casting, sign-in

- **Queue** is native app state: the script reports "video ended", Swift loads the next ID into the web player (`loadVideoByPlayerVars`) or navigates to the next watch URL. YouTube's own autoplay/playlists can be left alone or used as the queue when available.
- **Quality/speed** via the web player API (`setPlaybackQualityRange`, `setPlaybackRate`) or the native fullscreen player.
- **Sign-in** is a normal Google login inside a persistent `WKWebsiteDataStore.default()`. Keeping a default Safari-like user agent matters: Google refuses sign-in from web views that identify themselves as embedded apps. Reviews show both "signed out every other week" and "forced to login on hotel Wi-Fi" — signs of Google's device/session checks, not of a custom auth system.
- **Chromecast** needs the Google Cast SDK and a playable media URL (so it depends on the enhanced/custom player). **AirPlay** comes from the native fullscreen player.

## 6. Native alternatives (for reference, not chosen)

| Project | Approach | Notes |
| --- | --- | --- |
| [Yattee](https://github.com/yattee/yattee) | SwiftUI client over Invidious/Piped | Open source, no Google sign-in |
| [SmartTubeIOS](https://github.com/milika/SmartTubeIOS) | Native SwiftUI + InnerTube API + `AVPlayer` | Ad-free by using client contexts that return no ad fields; SponsorBlock, device-code Google sign-in; reimplements feeds/search/comments |
| [TubeHaus](https://github.com/biolend83/tubehaus) | Private client with optional self-hosted server | No Google account |
| [Youtube-no-ads](https://github.com/Arthurdotself/Youtube-no-ads) | Minimal WKWebView wrapper | Shows the visibility-spoof and fullscreen scripts |
| [YoutubeAdblock](https://github.com/SysAdminDoc/YoutubeAdblock) | Production userscript | Shows the current response-pruning key list and the SABR/SSAI limits |
| [yt-dlp docs on PoToken/SABR](https://ytdlp.org/guides/yt-dlp-youtube-player-client) | Extractor notes | Explains why direct-URL extraction keeps breaking |

These confirm the split: the **web-native wrapper** gets ad-free playback, sign-in and YouTube's UI for very little UI work; **native clients** get PiP/queue/background robustly but only by rebuilding every screen.

## 7. Implications for Onlyu (decisions taken)

1. Adopt the **web-native wrapper** with YouTube's own web UI. No custom feed, search, or player UI.
2. Block ads by **pruning the player response** in a `documentStart` script, plus content rules and DOM cleanup. Accept that server-stitched ads cannot be removed.
3. Do **not** ship an "Enhanced Player" in v1. PiP/fullscreen/AirPlay come from handing the web `<video>` to iOS's system fullscreen player.
4. Background play uses the audio-session + visibility-spoof + resume recipe.
5. Queue lives in native Swift, advanced by script events; prefer YouTube's own queue/autoplay when it is present.
6. Sign-in is YouTube's normal web sign-in in a persistent web view with a default user agent.
7. Ship scripts in the app bundle; no remote executable code.

YouTube's Voice boost has a page of its own: [VOICE_BOOST.md](VOICE_BOOST.md).

## Sources

- App Store: <https://apps.apple.com/us/app/video-lite/id1598997500>, <https://apps.apple.com/us/app/protube-video-browser/id6748081431>; iTunes lookup API; Apple customer-review RSS (250 recent reviews each, fetched 2026-12-19)
- Developer sites: <https://videolite.app>, <https://www.protubeapp.com>, Video Lite privacy policy (`lite-5e417.web.app/privacy_policy.html`)
- Reddit: r/ios "Video Lite: Ad Free YouTube that actually works great", r/ios "Is anyone here using Video Lite…", r/shortcuts "Opening YouTube links in non-Youtube app (Video Lite)", r/swift "How do apps like Musi and Demus enable background YouTube playback?"
- Stack Overflow: "WKwebview does not allow video being played in the background" (id 79585537); WebKit bug 198277 (background audio for web apps)
- GitHub: `Arthurdotself/Youtube-no-ads`, `SysAdminDoc/YoutubeAdblock`, `milika/SmartTubeIOS`, `yattee/yattee`, `biolend83/tubehaus`
- yt-dlp community docs on player clients, PoToken and SABR

---

## 8. Post-implementation confirmation (2026-12-21)

Phase 0 of the hybrid native `AVPlayer` experiment confirmed this conclusion on the device: the native player/composition/overlay mechanics work with a bundled clip, but YouTube's own page response was SABR-only for adaptive formats (no direct URLs), the only direct muxed URL (itag 18, 360p) returned HTTP 403 even from inside the page with cookies, and all 11 alternate InnerTube clients returned `LOGIN_REQUIRED` / HTTP 400 / 403 / UNPLAYABLE despite a signed-in session. Native AVPlayer video extraction is therefore recorded as **no-go**; the web player remains the primary engine and the spike code is dormant behind `ONLYU_NATIVE_VIDEO_SPIKE=1`. See `docs/PLAN.md` Phase 0 results.

**Correction (2026-12-25):** that no-go covers direct file URLs only. HLS was never requested. A cookie-free `IOS_PRODUCER` request returned an HLS manifest that played in AVPlayer on a Mac (1080p60); on the iPhone it was refused with the bot check (build 63) and then played once (build 64); dependability is not yet shown. Outside signs of fragility: yt-dlp lists no token requirement for `IOS_PRODUCER` today, but `ANDROID_VR` was fully blocked on 2026-08-17, and SmartTubeIOS moved iPhone playback to YouTube's embedded player. See `docs/PLAN.md`, "HLS re-check".

---

## 9. How the YouTube app avoids buffering (2026-12-27)

**Read** means seen in the source; **inferred** means our reading of it. The app's current settings aren't public: the iOS and
Android numbers come from player responses captured in July 2022.

| What | Values | Source |
|---|---|---|
| iOS buffer goal | 60 s readahead; dynamic goal 15 to 60 s, growing by 1 s steps; server goal 120 s (read) | [ios_video.json](https://github.com/TeamPiped/rustypipe/blob/main/notes/player/ios_video.json) |
| iOS, moving up in quality | `upshiftReplaceMedia: false` (read), so the new quality probably follows what is already loaded (inferred) | same |
| Android | 1.6 s to start, 5 s to go on after a stall, up to 120 s ahead, QUIC on (read) | [android_video.json](https://github.com/TeamPiped/rustypipe/blob/main/notes/player/android_video.json) |
| Web, December 2026 | Goal 15 to 120 s, 1.2 s to start; the server picks the quality (SABR) (read) | `playerConfig` of a public watch page |
| SABR | The client reports bandwidth, network type and what is loaded; the server answers with data and buffer goals (read) | [LuanRT/googlevideo](https://github.com/LuanRT/googlevideo/tree/main/protos/video_streaming) |
| Media3 (Google's Android player) | Moves up only with 10 s loaded, doesn't move down above 25 s, counts on 70% of the bandwidth (read) | [AdaptiveTrackSelection](https://github.com/androidx/media/blob/release/libraries/exoplayer/src/main/java/androidx/media3/exoplayer/trackselection/AdaptiveTrackSelection.java) |
| `AVPlayer` | `preferredForwardBufferDuration` 0 lets iOS choose; it is a wish, not a promise (read) | [Apple](https://developer.apple.com/documentation/avfoundation/avplayeritem/preferredforwardbufferduration) |

Not found: buffer goals for Wi-Fi against cellular, how far Shorts are preloaded, the size of the disk cache.

**Measured on the native player's own HLS stream (2026-12-27, a Mac on home Wi-Fi).** Bandwidth was never short, but the server
sometimes answers a single segment late:

| Video | Segments | First byte |
|---|---|---|
| Very popular | 75 at 720p | median 0.10 s, longest 0.25 s |
| 323K views | 75 at 720p | median 0.10 s, five over 1 s, longest 2.0 s |
| 323K views, 144p, middle | 1 | **19.7 s** |
| Three videos, first segment at 144p | 3 | 0.1, 1.0 and 1.9 s |

In the simulator three less watched videos never started within native's 14 s limit; for one of them `AVPlayer`'s log was read and
says `-12889` (no answer for a segment). Late answers look tied to segments nobody asked for recently (inferred). The YouTube app
doesn't use this stream. A deep buffer hides such a wait in the middle of a video, but not at its start.

## 10. Battery: what other players do (2026-12-29)

| Technique | Source |
|---|---|
| Nothing drawn over full-screen video | [Apple, energy guide](https://developer.apple.com/library/archive/documentation/Performance/Conceptual/EnergyGuide-iOS/HideControlsInFullScreenVideo.html) |
| Quality limited to the display by default | [Media3](https://developer.android.com/reference/androidx/media3/common/TrackSelectionParameters.Builder) |
| The wrong video surface costs up to 30% on some Android devices | [Media3](https://developer.android.com/media/media3/exoplayer/battery-consumption) |
| Quality depends on player and screen size | [YouTube help](https://support.google.com/youtube/answer/91449) |
| Video may still download without a view | [Apple forum](https://developer.apple.com/forums/thread/671528); seen in the simulator, TESTING.md §62 |

YouTube playing sound only in the background is inferred; no source found. How to measure:
[Power Profiler](https://developer.apple.com/documentation/xcode/measuring-your-app-s-power-use-with-power-profiler).

**Codecs, iPhone 14 Pro:** no swap is expected to save power while keeping every quality. Up to 1080p the native stream had only H.264
(hardware). 1440p and 2160p are VP9 (hardware); YouTube has no H.264 there and this phone has no AV1 decoder. In
[one study](https://arxiv.org/abs/2402.09001) on a development board, hardware AV1 took about 117% more decoding energy than VP9, and HEVC about 6% more.
**Unclear:** whether 10-bit VP9 (HDR) is decoded in hardware. No trustworthy figure for H.264 against VP9 in hardware was found.
