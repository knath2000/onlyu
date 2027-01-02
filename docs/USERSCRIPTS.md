# Injected script modules

These are injected by `ScriptLoader` in the order listed. All of them are plain browser JavaScript bundled with the app. Each module is an IIFE with a version constant, an idempotence guard on a `window.__onlyu*` global, and a `scriptInstalled` bridge message. `post(payload)` below means `window.webkit?.messageHandlers?.onlyu?.postMessage(payload)`.

Selectors and response keys change as YouTube ships new web builds. Treat every selector/key list as a **table at the top of the file** that is easy to update; verify on the device with Safari Web Inspector (see [SETUP.md](SETUP.md#debugging-with-web-inspector)).

---

## 0. `codec-guard.js` — injected at document start, all frames

Goal: keep YouTube on hardware-decoded VP9/AV1 at 2K/4K and keep software decode out of the picture. On the iPhone 14 Pro (A16) WebKit hardware-decodes VP9 up to 4K60 (and 10-bit VP9 in software), and has no AV1 decoder at all; A17 Pro and later add hardware AV1. YouTube encodes no H.264 above 1080p, so hiding VP9 caps every video at 1080p — that is what v0.7.0 did and v0.8.0 undoes.

**Status (v0.2.0, app v0.8.0):** implemented as specified below; verified by `scripts/tests/codec-guard.test.mjs` (`scripts/test-scripts.sh`).

- **Native policy (`WebViewConfigurationBuilder`):** appends only `video/mp4;codecs=av01|av1` to WebKit's private `_mediaContentTypesRequiringHardwareSupport` list (preserving the default HEVC entries) and sets `_allowMediaContentTypesRequiringHardwareSupportAsFallback` to `false` via guarded KVC calls. AV1 therefore can never be software-decoded. VP9 is not listed: WebKit on iOS already accepts VP9 only when its hardware decoder is registered. A tiny bootstrap script injects `window.__onlyuMediaPolicy = { version: 1, hardwareDecodeRequired: bool }` before the modules.
- **JS fallback (`codec-guard.js`):** installs only on YouTube hosts (`youtube.com`, `*.youtube.com`, `youtube-nocookie.com`, `youtu.be`) and guards on `window.__onlyuCodec`. VP9 and AV1 are never hidden; WebKit answers for them. The only guarded case is 10-bit VP9 (Profile 2, `vp09.02…`), which is software on Apple silicon: when WebKit reports it as supported and `window.__onlyuMediaPolicy.hardwareDecodeRequired` is false, `MediaSource.isTypeSupported` returns false, `HTMLMediaElement.prototype.canPlayType` returns `""`, and `navigator.mediaCapabilities.decodingInfo` resolves `{supported:false, smooth:false, powerEfficient:false}`. The original answer is consulted first, so nothing is hidden on devices where WebKit does not support it. One log line (`codec guard: hid 10-bit VP9 from the player (JS fallback): …`), install failures log a warning, and non-YouTube pages (including Google sign-in) are untouched.
- **Tradeoff:** the native setting is private API. It is used defensively (selector/KVC presence checks, read-back verification) and acceptable only for this personal, sideloaded app. If a future iOS removes the selectors, VP9 and AV1 fall back to WebKit's own answers and everything else keeps working.
- **Failure modes / verification:** if 2K/4K stutters, check Stats for nerds for the codec (`vp09` is expected) and measure `video.getVideoPlaybackQuality()` dropped frames plus `requestVideoFrameCallback` intervals before changing codecs; frame jank with 0 dropped frames points at the main thread (injected scripts), not decode. `codec-guard.test.mjs` covers VP9/AV1 pass-through, 10-bit VP9 hiding only when WebKit reports it, MediaCapabilities rewriting, native-policy mode, idempotence, and non-YouTube passivity.

---

## 1. `adblock.js` — injected at document start, all frames

Goal: YouTube's player never sees an ad to play, and enforcement prompts do not block playback.

**Status (v0.2.0, Phase 2):** implemented as specified below; verified by `scripts/tests/adblock.test.mjs` (`scripts/test-scripts.sh`). On non-YouTube hosts the module only posts `scriptInstalled` and does nothing else. The key tables at the top of the file are the single place to edit when YouTube changes payloads.

Implementation notes:

- `fetch` hook only inspects URLs matching `/youtubei/v1/(player|next|browse|search|reel|guide)`, returns a new `Response` built from the pruned JSON (original status, headers minus `content-length`/`content-encoding`, and `url` re-attached), and clones the original body before reading it.
- XHR is a fallback only; it shadows `responseText`/`response` on the instance (WebKit may refuse, in which case the page sees the unpruned body).
- `JSON.parse` runs a marker regex over the raw text first, so JSON without any ad key is returned untouched and uncounted.
- Pruning is an iterative walk (explicit stack, 200,000-node cap) so deep payloads cannot blow the call stack.

### 1.1 Response hooks

Install once (guard `window.__onlyuAds`). All hooks must preserve the original behaviour for non-matching data and must not throw into page code.

| Target | Technique | Notes |
| --- | --- | --- |
| `window.fetch` | Wrap; for `Response` objects whose URL matches `youtubei/v1/player`, `youtubei/v1/next`, `youtubei/v1/browse`, or `/youtubei/v1/search`, clone and read JSON, prune, return a new `Response` with a `JSON.stringify` body | Do **not** await/consume the original body; clone first |
| `XMLHttpRequest` | Patch `open`, `send`; add a `load` listener that prunes `responseText`/`response` for matching URLs | Some YouTube requests still use XHR |
| `JSON.parse` | Wrap; if the result is an object carrying player/feed ad keys, prune it and return the pruned object | Catches responses parsed from inline script strings |
| `window.ytInitialPlayerResponse` | `Object.defineProperty` setter; prune on assignment, getter returns the pruned object | Set inline by the watch page before the player initialises |
| `window.ytInitialData` | Same setter technique; prune feed/search ad renderers | Home, search, subscriptions |

Matching URLs can be loose (`/youtubei\/v1\/(player|next|browse|search)/`); pruning is a no-op when the keys are absent.

### 1.2 Fields to prune (player response)

From the object `value` (player response):

```js
delete value.adPlacements;                 // preroll / midroll placements
delete value.playerAds;                    // player ad config
delete value.adSlots;                      // older ad slot list
delete value.adBreakHeartbeatParams;       // ad break heartbeat
// anti-adblock upsell dialog payload
if (value.auxiliaryUi?.messageRenderers) {
  delete value.auxiliaryUi.messageRenderers.upsellDialogRenderer;
}
```

Also prune the same keys wherever they appear one level down: `value.playerResponse`, `value.playerResponse.playerConfig` is left alone unless evidence shows ad keys there (verify on device first).

Optional detection for diagnostics: if `value.playerResponse?.streamingData?.serverStitchedAd` (or similar marker) is present, post `{ type: "stats", script: "adblock", ssai: true }`. Do **not** try to strip the media stream; SSAI ads cannot be removed client-side.

### 1.3 Renderers to prune (feed / search / next)

Prune these keys from any object encountered during recursive pruning of `ytInitialData` / browse / search / next responses:

```
adSlotRenderer              promotedSparklesWebRenderer
promotedVideoRenderer       compactPromotedVideoRenderer
displayAdRenderer           companionAdRenderer
brandVideoSingletonRenderer statementBannerRenderer
feedAdViewModel             searchPyvRenderer
```

The watch-page related list ("up next") on the iOS web client is a `next` response like any other, but its in-feed promoted rows were not covered by the v0.8.0 key list (device screenshot, 2026-12-20: a "Sponsored" row appeared under a playing video). Verified InnerTube renderer names to add:

```
inFeedAdLayoutRenderer       adSlotAndLayoutMetadata
videoMastheadAdV3Renderer    adsEngagementPanelContentRenderer
```

`inFeedAdLayoutRenderer` is the wrapper for "Sponsored" cards in related/feed lists; it carries a nested `adSlotAndLayoutMetadata` object. Prune both. If a Sponsored row survives after that, inspect the live `next` JSON with Web Inspector before adding more keys — do not add broad text-based matching, which would also hide creator-marketed content.

Lists whose items become empty can be left empty (YouTube's web client handles an empty `contents` array). Do not remove `itemSectionRenderer.contents` wrappers themselves.

### 1.4 DOM cleanup (paired with `ui-cleanup.js`)

`adblock.js` owns the enforcement/anti-adblock dialogs because they are playback-critical:

- `ytd-enforcement-message-view-model`, `tp-yt-paper-dialog:has(ytd-enforcement-message-view-model)` — "Ad blockers violate YouTube's Terms of Service". Remove the element and let the page continue; if YouTube pauses playback, call `play()` on the video.
- "Experiencing interruptions?" prompts: `ytd-mealbar-promo-renderer`, `ytd-popup-container` dialogs whose text matches `/Experiencing interruptions|Ad blockers/i`. Click the dismiss/"Allow" button if one exists, else remove the dialog.
- "Video paused. Still watching?" (`yt-confirm-dialog-renderer`, `ytd-confirm-dialog-renderer`): click the confirm button when present. This dialog is YouTube's idle check, unrelated to ads, and fires often when the app is backgrounded (Phase 3).

Use a `MutationObserver` on `document.documentElement` (childList + subtree, throttled with `requestIdleCallback`/`setTimeout(…, 200)`) rather than a tight polling loop. Stop observing when the document is torn down.

### 1.5 Stats and logs

- `stats`: `{ type: "stats", script: "adblock", pruned, blocked, dismissed, ssai }`, leading + trailing throttle of 1.2 s (at most one message per 1.2 s; the latest counters always flush).
  - `pruned` — number of responses that had at least one ad key removed (player response, feed/search/next response, or an object assigned to `ytInitialPlayerResponse`/`ytInitialData`)
  - `blocked` — total number of ad keys removed across those responses
  - `dismissed` — dialogs/prompts handled: enforcement modal, "Experiencing interruptions?", "still watching?" auto-continue
  - `ssai` — `true` once a `serverStitchedAd` marker has been seen in any response
- `log` on hook installation failure or unexpected shape.

### 1.6 Failure modes / verification

- Ads return → check whether YouTube renamed fields; inspect `ytInitialPlayerResponse` in Web Inspector on a video with a known ad.
- Page breaks (blank home) → pruning removed something structural; narrow the renderer list.
- Enforcement modal → check selector still matches; YouTube sometimes changes the custom element tag.
- Verify with: a video with preroll and midroll ads, a search results page with ads, the home feed, Shorts.

---

### 1.7 v0.2.1 (build 59): one pass per object

`pruneInPlace` walks each object's own keys once and looks each up in a table of ad keys, instead of testing every ad key on every object. Output and counts are unchanged, including the upsell and SSAI checks, the node cap and frozen objects (compared against the old walk in `adblock.test.mjs`). The iPhone gain has not been measured.

### 1.8 v0.2.2 (build 72): no inline thumbnail previews

Feed previews are played by YouTube's own web player and cost stream, stats and caption requests. `pruneInPlace` now also removes `inlinePlaybackEndpoint` and `inlinePlayerData` (`PREVIEW_KEYS`, also in the marker regex), so first load, fetch, XHR and `JSON.parse` are covered. `navigationEndpoint` and the rest of each item are kept. The removals are counted in `state.previews`, not in the ad totals, and `removed inline preview data` is logged once per page. In a desktop browser at phone size this left no preview, stream, stats or caption requests while scrolling Home. It does not change the number of native player requests, and whether it makes YouTube's bot check rarer is unknown.

## 2. `background.js` — injected at document start, all frames

Remote pause follow-up (2026-12-23): the web fallback keeps remote command targets installed for the background session. A remote pause latches user intent in the page, and late `playing` events cannot clear it. Explicit play or a different video clears the latch. The Swift controller rejects stale Now Playing snapshots across command generations and logs command receipt and JavaScript delivery. The native handoff watchdog also respects paused intent. The user confirmed Dynamic Island / Control Center pause works on the iPhone 14 Pro after installation.

Goal: YouTube's page keeps playing when the app is backgrounded or the screen locks. Based on the technique in `Arthurdotself/Youtube-no-ads`, with a narrow resume window so that a user-initiated pause is respected.

**Status (v0.5.2, Phase 3):** Build 41 (`native-audio.js` v0.2.5-spike): handoff yield is readiness-gated — the page keeps the web video playing until native reports `prepared` for that video, then yields at the live clock; a never-ready player aborts without pausing/muting anything. **Device-confirmed 2026-12-21 (build 41): lock-screen controls show for the web fallback and play/pause works from the lock screen ("Awesome job that seemed to work").** `native-audio.js` also accepts native-probed alternate-client candidates via `nativeCandidate(videoId, itag)` (v0.2.4-spike) so `candidate=1` is reported for them; `hook LEAVE` logs `ids[last=… url=… cand=… posted=… native=… prepared=…]`. **v0.5.2:** implemented as specified below; verified by `scripts/tests/background.test.mjs` (`scripts/test-scripts.sh`). Build 40: native side now upgrades the web-fallback session to non-mixable exclusive and publishes Now Playing from the page so lock-screen commands are delivered (build 39 log showed no `pause received` under the mixable session). v0.5.2 adds the native `WebFallbackRemoteControl` bridge for the web-fallback path: lock-screen `pause` / `play` / `toggle` / `seek` arrive as `__onlyuBg.remotePause()` / `remotePlay()` / `remoteToggle()` / `remoteSeek(t)`, set an explicit user-pause flag, and are respected immediately by the pause-net, self-heal, `resume()`, stall watchdog and `enterForeground` return-resume (even inside the 3 s window) instead of being undone as a system transition pause. v0.5.1 (build 38): `enterForeground()` now calls the handoff `onEnterForeground` hook **before** deciding whether to run its final resume, so a handoff rollback can clear `active()` and restore/resume the web video without the foreground resume being suppressed by a stale handoff-active check. v0.5.0: `leaveForeground()` no longer permanently stops the self-heal timer when `window.__onlyuHandoff.active()` is true — `healTick()` already returns on its first line while a handoff is active, and the timer must stay alive so an aborted handoff / lock race falls back to the web video within the 3 s transition window. Since v0.4.6, `leaveForeground()` / `enterForeground()` also call the optional `window.__onlyuHandoff.onLeaveForeground(wasPlaying)` / `.onEnterForeground(wasPlaying)` hooks (a no-op when `audio-handoff.js` is absent). Since v0.4.7, while `window.__onlyuHandoff.active()` is true the old video resume paths stand down (pause net, self-heal timer, native `resume()` returns `false` and logs `skip:handoff-active`, `enterForeground` skips its own resume, `isPlaying()` reports the shadow audio). Only the **top YouTube frame** is active; sub-frames (embeds/iframes) and non-YouTube hosts get only the `window.__onlyuBg = { version }` marker and `scriptInstalled`, so they cannot fight the main player or touch Google sign-in pages. Since v0.4.8 the transition window is 3000 ms (see the v0.4.8 note below) instead of 1000 ms.

v0.3.0 (app v0.4.1) fix: v0.2.0 snapshotted `wasPlaying` only when a swallowed visibility event arrived, which could be after the system had already paused the video (recording "not playing"). Now Swift calls `leaveForeground()` on `willResignActive` while the app is still on screen and the video is still playing; swallowed events later in the same cycle keep that snapshot.

v0.4.0 (app v0.4.2) fix: on device the v0.4.1 snapshot worked (`left foreground while playing`) but no `resume()` attempt succeeded. The transition window is now 8 s (any pause inside it is undone; pauses after it, e.g. from the lock screen later, are respected) and three independent paths undo a transition pause: the `pause` event net, a page-side `setInterval` self-heal started by `leaveForeground()` (every 250 ms while in the window and `wasPlaying`), and native `resume()` calls (immediate, then every 250 ms for 8 s). Every resume attempt and every `play()` promise outcome is logged through the bridge to diagnostics.

v0.4.1 (app v0.4.3) fix: device logs (v0.4.2) showed the actual lock sequence — the system fires the `pause` event ~41 ms **before** `willResignActive` reaches JavaScript, and a stale cycle opened earlier by a swallowed `blur` had already expired. `leaveForeground()` then called `startCycle()`, saw the already-paused video and recorded `wasPlaying=false`; the tolerance check only ran in the other branch. Now `leaveForeground()` always opens a fresh cycle: `hiddenAt = now`, `wasPlaying = isPlaying(video)` or `true` if the last pause was within `TRANSITION_PAUSE_TOLERANCE_MS` (1000 ms) before the call.

v0.4.2 (app v0.4.4) fix: after returning to the app, a swallowed foreground `blur`/`visibilitychange` called `startCycle()` with `wasPlaying=true`, so the user's pause within the next 8 s hit the transition pause net and self-heal and was auto-resumed (device log 15:08:27–15:08:30: `pause during transition elapsed=536` right after `enterForeground`). Swallowed lifecycle events now only call `stopImmediatePropagation()` and never touch cycle state; only `leaveForeground()` opens a cycle and only `enterForeground()` closes it.

v0.4.3 (app v0.4.7) fix: the 8 s window made Dynamic Island pauses 4–8 s after backgrounding look like transition pauses and get undone. The window was reduced to 1000 ms; later pauses stop the self-heal timer and are respected.
v0.4.8 (app v0.9.9 build 32): device log 19:42 (lock after unmute) showed system pauses at 518 ms and 1521 ms after `willResignActive` — WebKit pauses again as it enters the background / audio interruption settles, so 1000 ms let the 1521 ms pause become a "user pause". The transition window is now 3000 ms (keeper resume attempts raised to 20 × 150 ms); in-page interaction still classifies user pauses, and a lock-screen pause made after 3 s is respected. `PlaybackAudioSession` now sets `.mixWithOthers` so activating at `willResignActive` does not interrupt WebKit's already-playing audio.

v0.4.9 (app v0.9.9 build 33): device log 19:57 (lock after miniplayer expand) showed the **ghost-playing** failure: the native handoff was not prepared (`AVPlayerItem` still `.unknown`), the single system pause at 1445 ms was undone by the pause-net (`play() resolved; paused=false`), then WebKit's media clock froze (t=11.48 at leave, 13.75 on return 12 s later) while `video.paused` stayed false and audio was silent — no further pause event arrived, so self-heal/native `resume()` skipped every retry as `skip:not-paused`, while the lock-screen Now Playing scrubber kept extrapolating progress from the "playing" state. The self-heal interval is now also a **stall watchdog**: while the element reports playing it checks that `currentTime` advances; if frozen for 900 ms it logs `stalled: video reports playing … pause+play kick`, calls `video.pause()` (its pause event is ignored for 400 ms as `stall-kick pause ignored`) and re-issues `play()` on the next task (`stall-kick: play() resolved`), retrying every ~900 ms for up to 8 s regardless of the 3 s user-pause window (a real user pause flips `paused=true` and stays respected). If still stalled at 8 s it logs `stalled playback gave up …` and pauses the element so Now Playing matches reality. `stateText()` now includes `t=` and `ready=`. **Device result:** confirmed working by the user on build 33 (2026-12-20).

v0.4.4 (app v0.4.8): `enterForeground()` resumes a pause that lands within 500 ms before returning when the video was playing in the background cycle (iOS pauses media as the app activates when returning from the Now Playing / Dynamic Island card); an earlier pause stays paused.

v0.4.5 (app v0.4.9): on a slow home-indicator swipe the system pause precedes `willResignActive` by up to ~1.4 s. `leaveForeground()` now treats a pre-pause as the transition pause when it is within 1000 ms unconditionally, or within `SLOW_TRANSITION_TOLERANCE_MS` (3500 ms) and not user-initiated. In-page `touchstart`/`pointerdown`/`mousedown`/`click`/`keydown` events are tracked (`lastInteractionAt`); an interaction within 1200 ms before the pause marks it user-initiated (the home-indicator swipe never fires in-page events). Log: `leaveForeground: playing=true (system pause N ms before resign)`.

### 2.1 What it does

```js
window.__onlyuBg = {
  version: "0.4.5",
  leaveForeground: function () { ... },     // native, on willResignActive (authoritative snapshot)
  enterForeground: function () { ... },     // native, on didBecomeActive
  resume: function () { ... },              // native, on didEnterBackground
  isPlaying: function () { ... },           // native, at interruption start
  resumeAfterInterruption: function () { ... } // native, after `.shouldResume`
};
```

1. **Visibility spoof** (only if the property is configurable; ignore failures):
   - `Document.prototype.hidden` → `false`
   - `Document.prototype.webkitHidden` → `false`
   - `Document.prototype.visibilityState` → `"visible"`
   - `Document.prototype.webkitVisibilityState` → `"visible"`
   - `Document.prototype.hasFocus` → `function () { return true; }`
2. **Swallow lifecycle events** in the capture phase on `window` and `document` (registered at document start, so before any listener YouTube adds later):
   `visibilitychange`, `webkitvisibilitychange`, `pagehide`, `freeze`, `blur`.
   Swallowed events only call `stopImmediatePropagation()` so YouTube's own listeners never run; they never open or modify a background cycle.
   **`leaveForeground()`** (from Swift on `willResignActive`, while the app is still on screen) opens the cycle with the authoritative `wasPlaying` snapshot; if the cycle was already opened by a swallowed event with `wasPlaying = false`, it re-checks the video now and treats a `pause` within the last 150 ms as the system's transition pause. **`enterForeground()`** resets the cycle when the app becomes active again. Since v0.4.4 (app v0.4.8): if the video was playing in the background cycle and was paused within 500 ms before the call — iOS pauses media as the app activates when returning from the Now Playing / Dynamic Island card — it calls `video.play()` again (`enterForeground: pause N ms before return -> resuming`). A pause made earlier than 500 ms before returning is a user pause and stays paused, so returning to the app opens playing when background playback was ongoing and paused when it was paused. Paused-before-leave therefore records `wasPlaying = false` and nothing will resume it.

Native side (app v0.4.10): the resume loop and the background task are decoupled. The task is ended only when the app returns to the foreground (or by a 28 s safety limit / system expiration), not after the resume loop, so WebKit has time to establish background audio before iOS can suspend the app (ending it at ~1.2 s caused silent background playback while `paused` remained `false`). Since app v0.9.9 build 32 the keeper issues 20 resume attempts (150 ms apart ≈ 3 s) to cover the extended window.
3. **Transition pause handling**: inside the 3 s window after leaving the foreground (and up to 1 s unconditionally / 3.5 s when non-interactive before it, for the system's pre-`willResignActive` pause), a pause of the main video is undone by three independent paths: (a) a capture-phase `pause` listener on `document` calls `video.play()` immediately; (b) the page-side `setInterval` self-heal started by `leaveForeground()` calls `video.play()` every 250 ms while the video is paused and the window has not expired; (c) native `resume()` calls. Since v0.4.9 the same interval is a stall watchdog when the video reports playing but `currentTime` is frozen (pause+play kick every ~900 ms for up to 8 s, then pause the element as a truthful fallback). Pauses after the window are logged as `pause after transition window -> treated as user pause`, stop the self-heal timer and are left alone, so a Dynamic Island / lock-screen pause works on the first press (v0.4.3: the window was 8 s, which swallowed presses made 4–8 s after backgrounding; v0.4.8: the 1 s window missed the second/third WebKit pause during lock, so it is 3 s again; see the v0.4.8 note).
4. **`resume()`**: called from Swift on `didEnterBackgroundNotification` (immediately, then every 150 ms, 20 attempts over ~3 s). If a video exists, is paused and not ended, `wasPlaying` is true and `hiddenAt` is within 3000 ms, call `video.play()` and return `true`; otherwise `false`. Each attempt logs its status (`play-called`, `skip:not-in-cycle`, `skip:not-was-playing`, `skip:window-expired`, `skip:no-video`, `skip:ended`, `skip:not-paused`) plus video/cycle state to diagnostics (attempts 1–3 and every 4th afterwards); `play()` logs `resolved` or `rejected (name message)`.
5. **`isPlaying()`**: true while the main video is actively playing (read by Swift when an audio interruption begins).
6. **`resumeAfterInterruption()`**: if a video exists and is paused (not ended), call `video.play()` and return `true`. Swift calls it only after an interruption ends with `.shouldResume` and only if `isPlaying()` was true when it began.

Target video: `document.querySelector("video.html5-main-video") || document.querySelector("video")`. Only react to `pause` events whose target is a `VIDEO` element.

7. **Picture check on return (v0.9.1).** iOS stops drawing a web video's picture in the background and may not start again, leaving a frozen frame under running audio (likely cause, not confirmed by a device log; WebKit bug 261834 is similar, but it was marked fixed in September 2023 and does not mention backgrounding or continuing audio). A clock and `paused=false` look healthy then. When `enterForeground()` ends a real background cycle, a check of up to 8 s waits for the main video to play and requests `requestVideoFrameCallback` again after each frame. It logs `picture ok after return` once at least two frames have arrived and the clock has advanced 1 s in this step. If the clock gets 0.8 s past the latest frame (or past the start, with none), it logs `picture stuck` (with the frame counts, state and whether native or web audio was in use; `seen` is the frames counted by this step) and tries one pause+play, then one seek to the current position, then stops with a warning. It is cancelled by a user pause, a video change or end, leaving again or an active handoff; skipped in PiP, for audio-only video (`videoWidth` 0) and without `requestVideoFrameCallback`. In native fullscreen it only logs. A clock that is not advancing is buffering and is left alone; a clock that jumps back restarts the measurement.

8. **Fullscreen pauses (v0.9.4).** Fullscreen's controls send no tap, so a pause there is only *assumed* to be the user's.
   - A later `play` / `playing` clears such an assumption (not during a background cycle or an audio handoff). Lock-screen pauses and pauses from a recognised control or tap stay strict: a stray `playing` is paused again, except as below.
   - In native fullscreen, a `play` (not `playing`) also clears a strict pause, because Play there sends no tap. Not during a background cycle or an audio handoff, within 1.5 s of the script's own `play()`, or within 1 s of a lock-screen pause. It logs `fullscreen play cleared the recorded pause`. A `play()` YouTube makes itself in fullscreen can't be told apart and will play.
   - A pause within 1 s after the app goes inactive (for example pulling down from the top) is the system's if the video was playing and nothing was tapped. Nothing is recorded, so playback resumes on return, or continues if the app is left. It logs `fullscreen pause N ms after going inactive -> the system's`.
   - After an inactive-only return with a playing video in fullscreen, one pause within 700 ms is undone.
   - `routeLost()` cancels a pending inactive-return resume, so audio doesn't restart on the speaker.

9. **Skipping WebKit's background pause (v0.9.5, app build 55).** `canSkipBackgroundPause()` is asked right after `prepareDeparture()`. True only when the departure snapshot says the current video is playing inline or in the miniplayer; false in PiP, in fullscreen, after a user pause, after the video ended and during an audio handoff. `BackgroundPlaybackKeeper` then arms `BackgroundPauseGuard` (ARCHITECTURE.md §7).
10. **Gap log (v0.9.5).** When the departure snapshot is playing, the media clock is compared with the wall clock over 3 s. It logs `audio gap leaving N ms (pause at +X, playing at +Y, clock moved Z s)` or `no gap leaving (clock moved Z s)` (with `, paused briefly` if a `pause` fired). Since v0.9.7 the same measure runs from `enterForeground()` when the video was playing through the background cycle, labelled `returning`. Offsets are from `prepareDeparture()` (`enterForeground()` when returning); a negative one is a pause that arrived first; `-` means no event, so the silence was a stopped clock. Buffering counts as a gap too. Cancelled by returning to the app; not measured after a user pause, a video change or an audio handoff.
11. **PiP pauses while leaving (v0.9.6, app build 57).** The floating window's button sends no tap, so a pause in PiP counts as the user's, except when the app is being left (a screen lock can pause PiP). Without a recent tap, a recorded user pause or an audio handoff, it is the system's:
    - within 3 s of going inactive with the video playing, before the background is reported: nothing is recorded and `leaveForeground()` resumes it. If the app returns without having been left and the video is still paused, it is recorded as the user's (a pause from Control Center stays paused).
    - within 1 s after `leaveForeground()`: `play()` again (`pip-pause-net`).

    A later PiP pause is the user's. A press in the PiP window or on the lock screen within about 1 s of leaving is undone; a second press sticks. PiP pause lines log `mode=`, `pipElement=` and `pipWanted=`.
12. **The web video keeps playing (v0.9.7, app build 58).** When the pause guard is armed, native calls `leaveForeground(true)`: `onLeaveForeground` is not sent, so the page never yields to native audio, and it logs `web video keeps playing; native handoff not used`. The heal timer and stall watchdog still run.

### 2.2 Native side (implemented in `App/BackgroundPlaybackKeeper.swift`)

```
willResignActiveNotification:            // app still on screen, video not yet paused
  PlaybackAudioSession.activate()
  await evaluate(leaveForeground())       // authoritative "was playing" snapshot
didBecomeActiveNotification:
  nativeHandoff.didBecomeActive()
  await evaluate(enterForeground())       // reset background cycle
  // does NOT activate the audio session (stays inactive in foreground)
didEnterBackgroundNotification:
  PlaybackAudioSession.activate()         // category .playback/.moviePlayback + .mixWithOthers
  begin UIBackgroundTask("Onlyu.KeepPlaying") with expiration handler
  cancellable Task: resume() immediately, then every 150 ms × 20 attempts (~3 s)
      (os_log debug per attempt; diagnostics info once when a resume is issued)
  end background task on foreground return, expiration, or ~28 s safety limit
willEnterForegroundNotification:
  cancel task, end background task    // does NOT re-activate the audio session
AVAudioSession.interruptionNotification .began:
  wasPlayingAtInterruption = await evaluate(isPlaying())
  diagnostics: "audio interruption began (reason=… category=… mode=… otherAudio=… nativePrepared=…)"
               "interruption began: wasPlaying=… nativePrepared=…"
AVAudioSession.interruptionNotification .ended:
  if options.contains(.shouldResume):
      PlaybackAudioSession.activate()
      if nativeHandoff.isPrepared: nativeHandoff.resumeAfterInterruption()
      else if wasPlayingAtInterruption: await evaluate(resumeAfterInterruption()) → diagnostics info if true
```

### 2.3 Failure modes / verification

- Audio stops on lock → check the audio session category/active state and that `UIBackgroundModes` contains `audio` in the built Info.plist.
- Video pauses and stays paused when backgrounded → YouTube paused via a path other than the `pause` event (e.g. replacing the video element or `loadVideoByPlayerVars`); check what the page does in Web Inspector.
- User pauses from the lock screen and it resumes → the 2 s window is too wide or `wasPlaying` was stale; tighten.
- "Still watching?" prompt appears while backgrounded → handled by `adblock.js` §1.4; verify the dialog selector.
- After a call/Siri the audio does not come back → check the interruption notifications in the device log (`audio interruption began/ended; shouldResume=…`); some interruptions end without `.shouldResume`, in which case playback is intentionally left paused for the user to resume.
- Sub-frame YouTube embeds must never apply the spoof → the `window.top === window` guard; the harness checks sub-frame passivity.

---

**v0.7.0 (lock-screen controls):** `remotePlay()` on an ended video rewinds and replays it. `remoteRestart()` goes to the start and plays. `expectNextVideo()` is called before native loads another video off screen: it clears pause intent and gives the new video (not the one being left) a fresh system-pause window.

## 2b. `audio-handoff.js` — feasibility spike (document start, top frame)

**Status (v0.1.2-spike, previous spike — disabled/not injected while the native AVPlayer spike is tested; file kept for reference):** tests whether WebKit's background/lock-screen video pause can be avoided by mirroring YouTube's **audio** MSE SourceBuffer into a hidden `<audio>` element (WebKit's `Audio` media type has no background/lockscreen playback restriction, unlike `Video`/`VideoAudio`). This is a spike, not the final product behavior; it has no YouTube UI-state / auto-advance handoff and the video is muted while the shadow plays.

What it does on a YouTube top-frame `/watch` page:

1. At document start wraps `URL.createObjectURL` (maps blob URLs to `MediaSource` objects) and `MediaSource.prototype.addSourceBuffer` / `ManagedMediaSource.prototype.addSourceBuffer`. It then wraps the **returned SourceBuffer instance itself** (`appendBuffer` / `remove` / `abort`) — opted in rather than prototype-patched because on iOS 26 YouTube uses `ManagedMediaSource` and the global `SourceBuffer` constructor may be absent. Runs only in the watch web view (`__onlyuRole === "watch"`).
2. Identifies the main `<video>`'s MediaSource via its `loadstart`/`play`/`playing` events and mirrors **only** audio-mime SourceBuffers into a hidden `<audio id="onlyu-audio-spike">` backed by a second MediaSource. Append data is copied, serialized behind `updateend`, and carries the real SourceBuffer's `timestampOffset`, `appendWindowStart/End` and `mode` at enqueue time; `remove`/`abort` are mirrored too.
3. Starts the shadow muted and in sync with the video (foreground drift correction when > 350 ms, tick every 500 ms), then atomically **swaps audible output**: shadow unmuted, video muted (`SWAPPED` log). The video element itself keeps playing muted.
4. On `willResignActive` → `background.js` calls `onLeaveForeground()`: marks background mode and pauses the (muted) video itself (`pausedVideoByHandoff`, so `background.js`'s pause net/self-heal/`resume()` skip while the handoff is active and only the audio element is left playing). On `didBecomeActive` → `onEnterForeground()` seeks the video back to the shadow's clock and resumes it, so the visible video catches up to the audio.
   - v0.1.2 diagnostics: sets `navigator.audioSession.type = 'playback'` (logged as `page audioSession type ... -> ...`), wraps `HTMLMediaElement.prototype.pause` to log `page pause() called on shadow (stack=…)` when page JS pauses it (a UA interruption bypasses JS), logs `muted/vol/videoTracks/audioTracks/readyState` in `shadow PAUSED` / `hook LEAVE` / `SWAPPED` / `tick bg=1`, and never copies a 0 `video.volume` onto the shadow (forces 1).
5. A user pause in the foreground (video `pause` within 1.5 s of an in-page touch/click/key) pauses the shadow; a later video play resumes it. A shadow error / setup failure / queue overflow (`FAIL`) tears the shadow down and restores the video's original mute state so YouTube audio keeps working.
6. Diagnostics (script `audio-handoff`, prefix `spike:`): `MSE hooks installed`, `audio SourceBuffer added`, `shadow created/sourceopen`, `mirrored append#N`, `SWAPPED ... drift=Nms`, `tick bg=0/1 ... drift=Nms`, `shadow PLAYING/PAUSED/ENDED`, `hook LEAVE ...`, `hook ENTER ...`, `FAIL ...`. The raw state is also available in Web Inspector as `window.__onlyuHandoff.status()`; disable at runtime with `window.__onlyuHandoff.disable()` or by setting `SPIKE_ENABLED = false` / removing the module from `ScriptLoader.modules`.

How to read the result: on a playing video the diagnostics should show `SWAPPED audio from shadow`; lock the screen or swipe home and the audio should continue with `hook LEAVE ... shadowPaused=false`, a `tick bg=1` line every 3 s with `shadowPaused=false`, and no `shadow PAUSED` until the user pauses. If the audio stops at lock, look for `shadow PAUSED` / `shadow ENDED` (WebKit interrupted the audio element too) or missing `tick bg=1` (process suspended); the spike then failed. Known spike limits: YouTube auto-advance/queue events stop while backgrounded (the video clock is paused), YouTube's mute button is overridden while the shadow is audible, and video quality/seek during background is not synced back.

Harness: `scripts/tests/audio-handoff.test.mjs` covers MSE hooking, audio-only mirroring, ordering, timestampOffset/remove, sync/swap, drift correction, system vs user pause, background leave/enter resync, and the fail-safe.

---

## 2c. `native-audio.js` — native AVPlayer handoff feasibility spike (document start, top frame)

**Status (v0.2.2-spike, build 38 — enabled by default for testing; device-confirmed 2026-12-21):** tests the native-audio route after the `<audio>`-mirroring spike showed WebKit interrupts even an audio-only MSE element at `willResignActive`. v0.2.0 fixed the lock-screen double-stream/echo and stuck-Now-Playing defects (page yields the web video + reports exact clock, native owns Now Playing). v0.2.1 fixed the lock-race silence (`onLeaveForeground` yields before `setPrepared(true)` when a candidate exists, `__onlyuHandoff.active()` means the handoff actually owns/yields audio, `handoffReturn` without a yield is a no-op). **v0.2.2 (build 38) fixes the no-candidate lock-screen pause:** a player response with no direct audio URL (SABR-only, all alternate clients `LOGIN_REQUIRED`/`ERROR`) was still stored in `candidateVideoId` and counted as a candidate. The page then paused + muted the web video and posted `handoffStart`; native ignored it on the video-ID mismatch (`current=-`), never marked the page yielded, and never sent `handoffReturn`. `background.js` treated the handoff as active (`skip:handoff-active`), so the pause was never undone and returning to the app left the video paused and muted. v0.2.2 tracks `candidatePostedVideoId` (set only when a direct audio URL is actually posted) and `preparedVideoId` (set by native `setPrepared(true, ..., videoId)`), and never yields without one. `handoffStart` is now a confirmed transaction: native explicitly replies `handoffAccepted` or `handoffRejected`, the page marks the pause/mute provisional and rolls back on rejection or a 700 ms ack timeout, native never unmutes without the page's yield (the old 450 ms fallback unmute was removed), `videoChanged` invalidates a stale native candidate on SPA navigation, and `onEnterForeground` rolls back any unreturned yield as a last resort. Confirmed by the user on device 2026-12-21 (build 38): unmute → play → lock now works instead of leaving playback paused.

**v0.2.10 (build 64):** the alternate InnerTube client requests are gone (`altRequest`, `nativeCandidate`, the retry queue). When the page offers no direct audio link the script only logs `no direct audio URL …`, and the web player keeps playing. Those requests posed as other YouTube apps and carried the login cookies; all of them failed in the last log, and they may have contributed to the bot check on Test H (not proven). The paragraphs and device findings below that mention them are history.

**v0.2.3–v0.2.5 (builds 38–41):** v0.2.3 added the not-ready timeout / queued-yield behaviour. v0.2.4 (build 40) added `nativeCandidate(videoId, itag)`: build 39 device log showed `handoff …. candidate=0 … ids[last=3i… url=3i… cand=3i… posted=- prepared=-]` even though native had logged `alt WIN … IOS_PRODUCER` and `candidate video=…` — the candidate came from Swift's alternate-client probe, not the page's `inspectPlayerResponse`, so `candidatePostedVideoId` was never set. `hasCandidate` now also accepts `nativeCandidateVideoId` and `hook LEAVE` logs `native=…`. v0.2.5 (build 41) gates the yield on readiness: build 40's `nativeCandidate` made the page yield immediately (`handoffStart … prepared=0`) while every alternate-client `AVPlayerItem` stayed `item=unknown` (headers and plain, `errorLog`/`accessLog` none); the 1.8 s not-ready abort then returned to a frozen web clock, producing ~2 s of silence and no usable lock-screen controls. Now `onLeaveForeground` with a candidate but `prepared=0` keeps the web video playing, records `pendingYieldVideoId`, and logs `handoff pending native readiness; web stays playing`; `setPrepared(true)` matching that video yields at the live clock (`native ready during leave -> yielding web video now`); a never-ready player aborts with `handoff ABORT reason=not-ready yielded=0`, `handoffReturn (no yield)`, nothing was paused or muted. **Device-confirmed 2026-12-21 (build 41): lock-screen controls show for the web fallback and play/pause works from the lock screen.** `NativeAudioHandoff` also logs `asset preflight host=… itag=… playable=… duration=…` and retries the next queued candidate on the 2 s readiness timeout; the alternate-client items still stayed `item=unknown`, so native handoff remains bypassed for those videos.

Page side:
1. Wraps `fetch` (outermost, around adblock's hook), `XMLHttpRequest`, and `ytInitialPlayerResponse` to capture `youtubei/v1/player` responses. Logs every audio `adaptiveFormats` entry (`itag:mime:bitrate:url:sig:n`) plus `serverAbr`, then picks the best direct `audio/mp4` URL (≤160 kbps preferred; `audio/webm` only as a logged fallback) and posts a bridge `nativeAudio` `candidate` message with videoId, url, mimeType, itag, bitrate, duration, title, channel, userAgent, hasN. If there is no direct URL (only `signatureCipher`/SABR), logs `no direct audio URL ...` and posts nothing.
2. Sends throttled `sync` messages (immediate on play/pause/seek/rate/videoId change, else every 500 ms): `{videoId, time, playing, rate, ended, duration}`.
3. When the captured response has no direct audio URL, asks nothing else of YouTube (v0.2.10): the web player stays in control. On such a video, locking from fullscreen or PiP relies on the web player's own resume, so a short gap is possible; inline and miniplayer playback use the pause guard.
4. Exposes `window.__onlyuNativeAudio` (`setPrepared(flag, reason, videoId)`, `handoffAccepted`, `handoffRejected`, `handoffReturn`, `status`) and a `window.__onlyuHandoff` shim so `background.js` suppresses its old video resume paths only while a handoff is pending or confirmed. `active()` is true while the page has yielded (pending or confirmed) and is cleared by rollback/rejection/timeout/return; `isPlaying()` only counts a confirmed handoff or a prepared native player following the web clock. `status()` includes `candidatePostedVideoId`, `preparedVideoId`, `handoffPending` and `handoffConfirmed` for diagnostics.
5. Kill switch for isolating audio-session interference: launch with `ONLYU_DISABLE_NATIVE_AUDIO=1` (e.g. `ONLYU_DISABLE_NATIVE_AUDIO=1 scripts/run-device.sh`). Native injects `window.__onlyuDisableNativeAudio = true`, `native-audio.js` stays passive (no capture, no native `AVPlayer`).

6. **Early-unmute guard**: device log 19:38 showed that tapping YouTube's "Tap to unmute" overlay while the watch player is still loading can be followed ~2 s later by a `pause` (no audio interruption). `native-audio.js` listens (capture) for `pointerdown`/`click` on `.ytp-unmute-box` / `.ytp-unmute-text` / `.ytp-unmute`; if the video is not actually playing (`paused`/`ended`/`readyState < 2`) the guard arms (`early-unmute tap video=… playing=0 readyState=… (guard armed)`). If a `pause` on the current watch video lands within 2.5 s it calls `#movie_player.playVideo()` + `video.play()` once for that videoId (`early-unmute guard: pause Nms after tap -> resume …`) and logs the play promise. Unmuting after playback has started logs `playing=1 (guard not armed)`.

`BrowserController.openWatch` stops home-feed previews before loading the watch page using `stopBrowsePlaybackJS` (walks light DOM **and shadow roots**, calls pause/stop on `ytm-video-preview` / `ytd-video-preview` / shorts preview elements, pauses + mutes all `<video>`, removes `<source>` children, clears `src` and calls `load()`, and calls `#movie_player.pauseVideo()`) and logs `preview stop (pre-watch…): videos=… playingBefore=… playingAfter=… previews=… shadowRoots=… [paused, time, src attr, currentSrc, readyState]` at +0 ms, +400 ms, +1200 ms. Device log 19:31/19:35 confirms `playingBefore=1 → playingAfter=0`; importantly, pausing the preview alone was not enough for the audio-session conflict — releasing its media source also matters.

`BackgroundPlaybackKeeper` logs `nativePrepared` and `interruption began: wasPlaying=…` for audio interruptions. `handoffReturn({time, playing, rate})` seeks the web video to the native clock, resumes/pauses, and pushes sync immediately.

Native side (`App/NativeAudioHandoff.swift`, owned by `BrowserController`, driven by `BackgroundPlaybackKeeper`):
- On a candidate creates an `AVURLAsset` (private `AVURLAssetHTTPHeaderFieldsKey` headers with the web view User-Agent, YouTube Referer/Origin), `AVPlayerItem`, and a muted `AVPlayer`; logs full status snapshots (`item=… player=… tcs=… wait=… keepUp=… dur=… loaded=[…]`) at creation and on every item/player status change.
- On failure logs full `NSError` chains (`domain#code`, underlying errors, `userInfo`), `AVPlayer.error`, `AVPlayerItem.error`, `errorLog()` events (HTTP status/domain/comment/uri/server/session) and `accessLog()` events; then hands back to the web player.
- In the foreground the muted player follows the web video (play/pause/rate, seeks if drift > 0.5 s), logs `sync webT=… playerT=… delta=…ms` every 3 s. Only when `item.status == .readyToPlay` does it call `setPrepared(true)` (`prepared duration=…`).
- **No foreground play kick**: an earlier `kick play muted` (`playImmediately(atRate: 1)` while `item.status == .unknown`) started AVPlayer audio in the foreground and interfered with WebKit; it was removed. Readiness is only re-checked (`readiness after-ready`, `readiness timeout+2s`).
- `willResignActive` (`BackgroundPlaybackKeeper.handleWillResignActive`): if prepared and the web video was playing, marks `inHandoff` + `pendingHandoff` and waits for the page's `handoffStart` (a bounded 1.8 s `no-page-start` timeout aborts to the web fallback), instead of unmuting immediately. Since build 38 there is **no fallback unmute without the page yield**: the page's `onLeaveForeground` mutes + pauses the web `<video>` and posts `handoffStart` with the exact `currentTime` (`handoffSkip` when the page is paused/ended). `handle("handoffStart")` explicitly accepts (matching player, even before `readyToPlay`) or rejects (`video-mismatch`, `no-player`, `not-left-foreground`, `handoff-aborted`); every outcome is sent back to the page as `handoffAccepted`/`handoffRejected` so a rejected/pending yield can roll back. `beginHandoff` zero-tolerance seeks the muted AVPlayer to that clock (if drift > 30 ms), installs remote commands, publishes Now Playing, then unmutes + plays (`handoff LEAVE unmuted playerT=… webT=… delta=…ms source=page|queued seek=0|1 nowPlaying=1`). Sync messages are ignored while `inHandoff`/`pendingHandoff` so the page's muted/paused state cannot overwrite the handoff intent. If web was paused, native stays muted/paused.
- **Lock-screen Now Playing during handoff (build 37):** `unmuteAfterHandoffSeek` calls `PlaybackAudioSession.activateExclusive()` (non-mixable `.playback` session; mixable apps are ignored by the lock screen) after the handoff seek and right before unmuting, logging `now playing: exclusive audio session ok (handoff) …`; it does not deactivate an active session to switch category. `MPNowPlayingInfoCenter` info from the candidate metadata (`title`, `channel` → artist, duration, elapsed, rate, default rate) and `playbackState` (`playing`/`paused`), logged on state changes (`now playing: published …`); re-published every 500 ms while in handoff because WebKit's paused web player keeps updating its own entry. `UIApplication.shared.beginReceivingRemoteControlEvents()` is called before installing commands, and the refresh loop also re-adds our own remote-command targets (removing only our stored tokens) in case WKWebView wipes them when its video pauses, and re-asserts the exclusive session (`ensureExclusiveSession`), logging `audio session: exclusive category was lost; re-asserted` if WebKit downgraded it. Each tick logs `handoff tick [item/player status, tcs, wait, keepUp, loaded ranges, playerT, rate] session=…` on tcs change or every 1 s; a 2 s no-progress watchdog while `lastWebPlaying` re-kicks `playImmediately` when `tcs != playing` and otherwise aborts via `abortPendingHandoff(reason: "native-not-playing")` back to the web video (mixable active + `handoffReturn` + `setPrepared(false)`). `AVPlayerItemPlaybackStalled` is logged. Abort/skip/end return the session to mixable via `returnToMixableActive()`, and `didBecomeActive` calls `restoreForeground()`. `MPRemoteCommandCenter` targets are installed only for the handoff: `play`, `pause`, `togglePlayPause` drive the native player (and update `lastWebPlaying` so unlock respects a lock-screen pause), `changePlaybackPosition` seeks it zero-tolerance.
- `didBecomeActive`: cancels fallback, clears Now Playing + removes remote commands (`now playing cleared`), mutes/pauses the native player, and evaluates `handoffReturn` so the web video restores its prior mute state, seeks to the native clock and resumes/pauses (`handoff ENTER …`). `itemEnded` during handoff does the same with `playing:false` at the item duration so the page is never left muted/paused.
- **Lock race with preparation (v0.2.1, updated v0.2.2):** `willResignActive` always latches `leftForeground` + `wasPlayingAtLeave`, even when the item is still `.unknown` (`leave: native player not ready ... will hand off when ready`) and arms a 1.8 s not-ready timeout. A `handoffStart` arriving before readiness is accepted and queued (`handoffStart queued until native player ready`); `markPrepared` starts the queued handoff while backgrounded (`prepared during leave with queued page yield ... starting handoff`), or waits for the page's `handoffStart` with a `no-page-start` timeout. Sync and `applySync` are ignored for the whole left-foreground session. On timeout or player failure, `abortPendingHandoff` logs `handoff ABORT reason=…`, restores the page via `handoffReturn` when the page yielded, and calls `setPrepared(false)` so `background.js`'s heal timer (now kept alive during handoff) resumes the web video. `handoffSkip` cancels the timeout and keeps native muted. `videoChanged` invalidates the old `videoId`/player/candidate on SPA navigation so a stale stream can never be unmuted for a new video. Since build 38, `handoffReturn` is still a no-op if the page already rolled back (`pausedByHandoff === false`), and `background.js` v0.5.1 calls `onEnterForeground` before its final resume decision so a rollback is not suppressed.
- Any failure calls `setPrepared(false)` so the old web background behavior stays in control. Not covered in this spike: background auto-advance/queue, seeking while backgrounded, SSAI/live streams. `browser dismiss` stops the native player.

**Device findings (2026-12-20, iOS build 32):**
- **URL extraction is solved:** InnerTube `ANDROID` and `IOS` return SABR-only (`url=0`). `IOS_PRODUCER` (clientName `IOS_PRODUCER`, version `0.147.945`, id 92, producer UA, iPhone extras; no client API key — page key fallback) returns direct `audio/mp4` itags `140` (~132–137 kbps) and `139` (~51–57 kbps), no `n` param, unciphered; `ANDROID_VR` (id 28, `1.65.10`) also worked earlier (itag 140 + muxed 18). Probe (`Range: bytes=0-1023`) returns **HTTP 206 `audio/mp4` both with the client headers and plain (no headers)** — so headers are not required and the URL is not 403/PO-token-gated at the probe level. Client order: `IOS_PRODUCER, ANDROID_VR, VISIONOS, ANDROID, IOS, WEB_EMBEDDED_PLAYER, TVHTML5`.
- **Remaining native blocker:** `AVPlayerItem.status` stays `.unknown` forever (`dur=-`, `loaded=[]`, `playerT=0`, `keepUp=0`) while `AVPlayer.status` reaches `.readyToPlay` and the item never errors; no `prepared duration=…` ever logs. Earlier `ANDROID_VR` attempts failed with `FAILED unknown error` (before the detailed error/errorLog logging). Next experiments: muxed `itag 18` MP4, plain `AVURLAsset(url:)` (plain probe already passes), and checking whether the asset needs different load options/range handling.
- **Audio-session findings (critical):**
  - Activating the main-process `PlaybackAudioSession` while WebKit is audible interrupts WebKit: `press target=ytp-unmute-box` → `audio interruption began (reason=0 … otherAudio=true)` → WebKit pauses the video; interruption never ends so it stays paused. Launch-time activation persisted because `handleDidBecomeActive()` re-activates on app launch. Fix: keep the session inactive in the foreground (no activation at launch, `didBecomeActive`, or `willEnterForeground`), activate only on `willResignActive`/`didEnterBackground`/interruption `.ended`, and use `.mixWithOthers` so `willResignActive` activation doesn't interrupt WebKit's already-playing audio.
  - A foreground muted `AVPlayer` `playImmediately` kick also interfered with WebKit; never start AVPlayer playback while the web player is audible in the foreground.
  - Removing the kick + early-unmute guard fixed the live-thumbnail unmute pause (both immediate unmute and delayed unmute now play).
  - Locking produces multiple WebKit pauses (see §2 v0.4.8): the 3 s transition window + 20 native retries is what makes lock-screen audio continue in the old fallback path while the native handoff is not prepared.
  - A single system pause can still leave WebKit ghost-playing (`paused=false`, clock frozen, no further pause event); see §2 v0.4.9 stall watchdog. The native `AVPlayerItem` unknown blocker remains to be fixed.
**Build 38 device finding (2026-12-21, iOS build 38):** user confirmed the unmute → let play → lock flow now works. Needed diagnostics for the no-candidate case: `handoff not armed (no native candidate); web fallback stays in control`, `handoff ack timeout …`, `handoff rejected by native reason=…`, `handoff rollback (…) -> restoring web video`, `handoffStart rejected: …`, and `handoff LEAVE page never started a handoff; aborting (no-page-start)`.
- **v0.2.6 (Stage 2A):** leaving in PiP posts `handoffSkip` (`reason: "pip"`) and drops a waiting yield. Before, native timed out after 1.8 s and the video stayed unprepared. `didBecomeActive()` also re-sends `setPrepared(true)` when the item is still ready. Native messages go to the watch view only, and `dismissWatch` stops the handoff before hiding it.
- **v0.2.12 (build 89):** no `sync` post while the native player is active (native ignored it); video changes are still handled, and the first tick after a hand-back posts at once.
- Diagnostics script name `native-audio`, prefix `native:`. Harness: `scripts/tests/native-audio.test.mjs` (covers no-URL/non-candidate leaves, rejection rollback, ack timeout rollback, accepted handoff, and foreground recovery).

---

## 3. `fullscreen.js` — injected at document start, all frames

Goal: a working fullscreen button on iPhone that sends the `<video>` to iOS's native fullscreen player (which supplies PiP, AirPlay and the lock-screen controls), a PiP button in YouTube's standard player controls (left of CC), and helpers for native/JS PiP.

**Status (v0.2.7, Phase 4, app v0.9.4):** implemented as specified below; verified by `scripts/tests/fullscreen.test.mjs`. Adds besides §3.1–3.2: the in-player PiP button, the PiP guard, (v0.2.5) the shared **top-controls layer**, and (v0.2.7) **playback-controls auto-hide** described at the end of this section. The portal itself was confirmed on device in build 27; v0.2.7 was installed on the phone and accepted by the user on 2026-12-20.

### 3.1 Fullscreen restoration

If `document.fullscreenEnabled` and `document.webkitFullscreenEnabled` are both falsy (which is the iPhone situation):

- Define `document.fullscreenEnabled` / `document.webkitFullscreenEnabled` getters returning `true`.
- Replace `Element.prototype.requestFullscreen` / `webkitRequestFullscreen` / `webkitRequestFullScreen` with a function that finds the target video (`this` if it is a `VIDEO`, else the page's main video) and calls `video.webkitEnterFullscreen()` when available, returning `Promise.resolve()` / `Promise.reject(TypeError)` accordingly.
- `document.exitFullscreen` / `document.webkitExitFullscreen` → if `document.fullscreenElement`/`webkitFullscreenElement` exists call `document.webkitCancelFullScreen?.()` or the video's `webkitExitFullscreen()`; return `Promise.resolve()`.
- Leave everything untouched when the real API exists (iPad, macOS).

### 3.2 PiP helpers

- Strip `disablePictureInPicture` from videos as they appear (MutationObserver or on `play`), and cancel YouTube's `leavepictureinpicture` handlers if they immediately exit PiP (verify on device before adding any suppression; some builds do not need it).
- Expose:
  ```js
  window.__onlyuFs = {
    version: "0.2.4",
    enterFullscreen: function () { ... video.webkitEnterFullscreen() ... },
    enterPiP: function () { ... },
    exitPiP: function () { ... },       // clears the guard, then switches inline
    isInPiP: function () { ... },
    isPiPWanted: function () { ... }
  };
  ```
  `enterPiP` tries `video.webkitSetPresentationMode("picture-in-picture")`, then `video.requestPictureInPicture()`. It is called from a native button tap; if WebKit refuses it because the call did not originate from a page gesture, the system fullscreen player's own PiP button remains the fallback (same as Video Lite's behaviour).

### 3.3 Failure modes / verification

- Fullscreen button missing → the script did not install before the page's feature detection ran, or YouTube's own handler overrides ours; verify with Web Inspector.
- Native player opens but no PiP button → check `allowsPictureInPictureMediaPlayback`, the audio session category, and the `audio` background mode.
- PiP opens then immediately closes → YouTube's `leavepictureinpicture` handler or the video element being torn down; record in diagnostics.
- Exiting fullscreen leaves the page in a broken state (black player, no controls) → note which videos reproduce; usually YouTube's own player reacting to presentation-mode changes.

### 3.4 v0.2.0 implementation notes (app v0.5.0)

- **PiP button (standard player):** `ensurePipButton()` finds the CC button (`.ytp-subtitles-button` inside `#movie_player`, with aria-label fallbacks) and inserts a `button.ytp-button.onlyu-pip-button` immediately before it in the same control bar (fallback: end of `.ytp-right-controls`). The button has an inline SVG PiP glyph (outlined screen + filled mini screen), `aria-label`/`title` `Picture in picture`, and an active style (`data-onlyu-pip-active="1"`, red) while PiP is active. Its capture-phase `click` handler stops the event so YouTube's player controls do not also toggle playback, then calls `enterPiP()` synchronously in the tap gesture. A MutationObserver (debounced 120 ms) + 1.2 s sweep + `yt-navigate-finish` / `yt-page-data-updated` / `play` / `loadedmetadata` events strip `disablePictureInPicture` and keep exactly one button in place after YouTube re-renders the player. Insertion logs `PiP button added before CC button`.
- **Why PiP snapped back:** YouTube's player reacts to PiP entry (`webkitpresentationmodechanged` → `picture-in-picture`, `enterpictureinpicture`, or leaving native fullscreen into PiP) by switching the video back inline (`webkitSetPresentationMode("inline")` / `exitPictureInPicture()`). The guard sets `pipWanted` as soon as Onlyu requests PiP or observes PiP begin; it swallows those entry events at window capture (registered at document start, before YouTube), refuses programmatic `"inline"` calls while the video is actually in PiP, and logs each suppressed attempt once per 1.5 s as `PiP guard: suppressed <reason>; mode=…`. When the user closes PiP or taps the PiP window to return, the mode becomes `inline`; the guard clears, the exit event is allowed to propagate, and YouTube restores its inline player (this also allows YouTube's own inline switch again). `exitPiP()` clears the guard before switching inline so Onlyu itself is never blocked.
- **Diagnostics:** `PiP button added before CC button`, `enterPiP: webkitSetPresentationMode("picture-in-picture") requested; mode=…`, `PiP started (presentationmodechanged -> picture-in-picture)`, `PiP guard: suppressed …`, `PiP ended (…)`, `PiP did not start; …` (after a 1.8 s verify if the mode never became PiP, e.g. a refused gesture).


**PiP from the fullscreen player (v0.3.0, Stage 4).** The video in fullscreen is allowed to use PiP, so the system player shows its button. iOS can also move it into PiP on its own when the app is left, and the page can't tell the two apart at once. 300 ms after PiP starts from fullscreen, it is kept if the app is still active (`__onlyuBg.isLeaving()` is false) and closed to audio only if the app is being left. While that is undecided or closing, `__onlyuFs.isDroppingPiP()` is true: `background.js` doesn't read pauses as the user's, and the leave hook and web-fallback controls don't treat PiP as active. PiP from the inline player is still only the in-player button's.

### 3.5 v0.2.1 fix (app v0.5.1): standard-player PiP button not showing

The v0.2.0 button only looked for `.ytp-subtitles-button` / caption aria-labels and built its SVG with `innerHTML`. On the current mobile watch page the top-right controls (autoplay toggle, `CC`, gear) use different markup, so the CC button was not found (or the insert was rejected), and no PiP button appeared. v0.2.1:

- `findCCButton()` scans `#movie_player` (and `.html5-video-player`) buttons, `[role="button"]`, `yt-button-shape` and the old `.ytp-subtitles-button` selectors, keeps only **visible** candidates (`getClientRects().length > 0`, non-zero box), and matches class `.ytp-subtitles-button`, aria-label `subtitles` / `closed captions` / `captions`, or textContent `CC`. Actual `<button>` elements win over wrappers; a final global scan of clickable elements covers unusual markup.
- The button is inserted immediately **before the CC button** in the CC button's own row, so the autoplay toggle and all other controls stay exactly where they were.
- Icon SVG is created with `createElementNS` (no `innerHTML`), so Trusted Types / CSP never blocks it.
- Button styling is self-contained in `#onlyu-pip-style` (`display: inline-flex; width/height 44px; background transparent;` 26 px SVG) and no longer depends on YouTube's `.ytp-button` rules. Active PiP state turns the glyph red via `data-onlyu-pip-active="1"`.
- If no CC anchor is visible yet, the button is appended to `.ytp-right-controls` or, as a last resort, absolutely positioned as an overlay in `#movie_player` (top: 8 px; right: 104 px; translucent circle) and later moved next to CC once it appears. A throttled debug line `PiP button: no CC button / control bar / player found yet` is logged when there is nothing to attach to.
- Insertion logs `PiP button added before CC button (<tag.class aria="…" text="CC">)` with the matched element description, or the overlay/control-bar fallback line.


### 3.6 v0.2.2 fix (app v0.5.2): spacing / overlapping autoplay toggle

v0.2.1's class/button/aria scan still did not recognise the mobile watch page's CC control, so the button fell back to the fixed overlay (`position:absolute; top:8px; right:104px`), which landed on top of the autoplay toggle. v0.2.2:

- `findCCButton()` keeps the class fast path (`ytp-subtitles-button`, `[class*="subtitles-button"]`, `[class*="captions-button"]`) and adds a broad scan of every visible element in `#movie_player` (then `document`) matching text `CC`, a subtitles/captions aria-label, or class `subtitles-button` / `captions-button`. Innermost matches are kept (ancestors dropped), shortest text wins, and `controlFor()` walks up from the inner node to the control-sized clickable box using rect sizes (`rect.width > base.width + 48` or `rect.height > base.height + 24` means we reached the toolbar row and must stop before it).
- The PiP button is inserted as a **real sibling immediately before the CC control** in its own row, so the flex row reflows and keeps every control in place: autoplay toggle — PiP — CC — gear. The autoplay toggle is never modified or moved by us.
- Sizing and spacing: button 40×40 px, inline SVG 24×24 px, `margin: 0 3px`, transparent background, white glyph (red while PiP is active). No longer relies on YouTube's `.ytp-button` dimensions.
- Fast path: once the button is immediately before a CC-like sibling, sweeps only update its active state instead of rescanning the player. Duplicates are removed after re-renders.
- Overlay fallback (only if no CC control exists anywhere) is now top-left (`top: 8px; left: 8px`) with a translucent circle, so it can never cover the autoplay toggle. Insertion logs `PiP button added before CC button (<matched control description>)`.


### 3.7 v0.2.3 fix (app v0.5.3): real collision with the autoplay toggle

v0.2.2 inserted the PiP button as a sibling immediately before the mobile CC control, but the mobile top bar positions the autoplay toggle independently of the CC/gear group, so the new button landed on top of the autoplay pill's right half (user screenshot). v0.2.3 keeps the sibling insertion and adds a measured spacing guard:

- `layoutPipButton()` runs after insertion, 250 ms later, and on every sweep/fast-path call. It measures the PiP button's rect and collects visible controls in the player whose rect is on the same row, starts to its left, and reaches closer than 10 px to the button's left edge.
- The first pass searches `button`, `[role="button"]`, `[class*="autonav"]`, `[class*="autoplay"]`, `yt-button-shape`, `label`. If nothing matches (the autoplay toggle can be a custom element, like the mobile CC control), it scans every element in the player subject to a control size bound (max 140 px wide and 80 px tall, or 3×/2× the PiP button size) and skips video/canvas/iframe/img.
- Only outermost overlapping candidates are kept (so an inner pill and its wrapper are not shifted twice); the closest one (largest right edge) is shifted left by `overlap + 10 px` using the independent CSS `translate` property with `!important`. The DOM position of YouTube's controls is never changed, and the PiP button itself is not moved.
- Shifts accumulate per element so repeated sweeps do not oscillate; once the rect is 10 px clear no further shift is applied. The guard logs `PiP spacing: shifted control left by Npx (<control>; left=… right=…, button left=…)`.

### 3.9 v0.2.7 top-controls portal + playback-controls auto-hide

The mobile web watch page draws its top controls (autoplay toggle, CC, gear) inside `#player-control-overlay > .player-controls-content`, with `div.player-controls-background` as a full-width sibling touch surface that YouTube's overlay handlers treat as "tap on the video" (scrub bar / pause / skip). Build 26 diagnostics showed the v0.2.5 layer (inside `#movie_player`) hit-tested to `div.player-controls-background.contrast-audit-fixes` for every control, and the scan over `#movie_player` found no CC/autoplay/settings because those controls live inside the overlay.

Fix — one portal per watch page, embedded player only (native fullscreen `webkitEnterFullscreen` unchanged):

- `html.onlyu-controls` is set once the watch player exists. `fullscreen.js` v0.2.6 creates `<div data-onlyu-top-controls="1" class="onlyu-top-controls">` as the **last child of `.player-controls-content`** (fallback `#player-control-overlay`, then `#player-container-id`): `position:absolute; inset:0; pointer-events:none; z-index:2147483647`. Because it is a later sibling in the overlay's own stacking context it paints above `.player-controls-background`; the portal itself lets touches through, its children re-enable pointer events.
- Discovery: `scanYoutubeRow` scans `.player-controls-content` / `#player-control-overlay` / `#player-container-id` / `#movie_player` for visible top-band buttons and classifies them as `autoplay` | `CC` | `settings`. Logs `portal inside <parent>` (with the overlay subtree) and `portal scanned top controls: …`; if nothing is found, logs `portal scan found no autoplay/CC/settings; overlay subtree: …`.
- The **real YouTube buttons** are moved into the portal (handlers/menus stay attached), get `data-onlyu-top-kind`, and capture-phase press handlers that stop propagation to the overlay touch surface. Onlyu's PiP button and the chevron (miniplayer.js) are portal children too. Row layout: chevron top-left (8,8,40×40), PiP top-right, autoplay/CC/settings right-aligned between them without overlap (measured y/width kept); positioned with inline `!important` left/top/width/height/`z-index: 2`/`pointer-events: auto`.
- YouTube's own bars (`player-top-controls`, `.player-controls-top`, `.player-controls-top-right`, `.ytwPlayerTopControlsHost`, `.ytp-chrome-top`) are hidden while the portal owns the row.
- **Video pages only (v0.3.4):** YouTube keeps an empty, zero-height player on browsing pages, so the PiP button and row layout run only when the path is `/watch` or `/shorts`. Elsewhere the PiP button is removed and the portal is hidden (`data-onlyu-watch-page="0"` on `<html>`).
- **Auto-hide (v0.2.7):** one state on `<html>`, `data-onlyu-playback-controls="shown|hidden"`, owns both YouTube's playback chrome (pause / play / skip / scrub, which lives in `.player-controls-content` with the portal) and the top row (`data-onlyu-top-shown`). Shown keeps `.player-controls-content` at `opacity:1; visibility:visible`; hidden sets that content to `opacity:0; visibility:hidden; pointer-events:none` and disables pointer events on all descendants, so the video surface underneath receives the next tap. The top row and playback chrome therefore appear and disappear together.
- **Auto-hide timing:** `AUTOHIDE_DELAY_MS` is 1200 ms. While the video is playing, a short tap (release within `AUTOHIDE_TAP_MAX_MS` = 800 ms and with at most `AUTOHIDE_TAP_SLOP` = 12 px movement) on the video, player background or empty overlay space toggles both groups when the finger lifts, with no fade (v0.3.3): hidden → shown (timer armed), shown → hidden, playing or paused. The miniplayer only ever shows. Touch-down alone does nothing, so a scroll/swipe starting on the video never toggles. Wrappers such as `.player-controls-middle…`, `.player-controls-bottom` and `#player-control-overlay` itself count as video; buttons, `a`, `[role="button"]`, `yt-progress-bar`, `[role="slider"]`, `input`, `label`, the top row and menus do not, and never hide the controls. **One toggle per tap:** iOS follows pointer events with touch, then delayed mouse and click events, so `touchstart` / `mousedown` are ignored while a press is in progress, `mousedown` is ignored for 700 ms after a pointer/touch release, and the click's "show" is skipped for the same period. `pointerdown` is never ignored, so fast repeated taps all count. A press on a control shows both immediately, holds the timer while the finger is down, and re-arms it on release; a click with no pointer sequence does the same. The timer hides both groups together. Pausing or ending shows both with no timer (a tap can then hide them; a new `pause` shows them again); resuming playback (`play` / `playing`) re-arms it. A visible playback/options menu (`AUTOHIDE_MENU_SELECTOR`) or a held control suspends the hide; the 250 ms retry hides once the menu closes or the control is released. Navigation and resize refresh the state from whether the video is playing. The miniplayer card (`html.onlyu-miniplayer`) is left to its own controls. Taps outside the player and control isolation are unchanged (control handlers still receive the press; nothing is prevented on pointerdown).
- Re-home: a MutationObserver (throttled 400 ms) + the 2 s sweep drop a stale portal and re-create it as the last child of the current `.player-controls-content`; controls already in the portal are re-placed from their stored slot. A re-created portal inherits the current hidden/shown state.
- Diagnostics: `hit test (placed|sweep): PiP rect=… hit=self | chevron … | autoplay … | CC … | settings …`, `press target=<tag> video=<bool> kind=<autoplay|CC|settings|onlyu|-> portal=<bool> xy=… shown=…`, and `playback controls auto-hidden|shown (<reason>)` on state changes, or `playback controls hidden (video-tap)` for a tap. `hit=div.player-controls-background` or `portal=false` on a control means the portal is not on top.
- Harness `scripts/tests/fullscreen.test.mjs`: portal is the last child of `.player-controls-content`; real buttons moved + tagged + placed; `elementFromPoint` at each control returns the control (none hit the background); presses on the video, background, bottom chrome and portal controls keep both groups up and capture handlers stop; re-render re-homes the portal; hidden duplicates ignored; portal CSS checks; and the real-timer state machine covers auto-hide after play, tap-on-release to show, swipe/drag ignored, paused stays visible, resume hides, open-menu suspension and held-control suspension. `miniplayer.test.mjs`: chevron joins a portal under `#player-container-id` as well as inside `#movie_player`.

### 3.10 Top-row layout normalization + initial-load retry

Follow-up to §3.9 in `fullscreen.js`:
- **Layout, spacing, and alignment:** `placeOnlyuSlots()` and `placePortalChild()` now share `TOP_ROW_PAD_X = 12`, `TOP_ROW_Y = 8`, `TOP_ROW_BTN_SIZE = 40`, and `TOP_ROW_GAP = 8`. Every control sits on the same horizontal axis (`y = 8`, `height = 40`); `chevron`, `CC`, `settings`, and `PiP` share a uniform `40×40` circular `rgba(0, 0, 0, 0.38)` background, while `autoplay` uses a `40px`-high rounded pill with `8px` spacing between all adjacent right-side controls.
- **Initial-load visibility:** `portalMissingTopControls()` checks whether `autoplay`, `CC`, and `settings` have all been moved into the portal. While any are missing, `placeTopControls()` schedules a fast retry (`200 ms`, capped at `ROW_RETRY_MAX = 10` per navigation) and `showPlaybackControls('video-tap'|'video-click')` / `onPlaybackPlay()` force a rescan instead of waiting for the 2 s sweep, so all top-row buttons appear together from the start rather than showing only PiP until a second tap.
- **Late-created overlay (v0.3.1):** YouTube doesn't build `#player-control-overlay` at load; it appears about 220 ms after the first tap on the video (seen on m.youtube.com with mobile emulation). By then the load-time retries were spent and the tap had just scanned, so the next scan was up to `ROW_SCAN_MS` away and only the chevron and PiP showed. Now `ensureTopLayer()` resets `scanned` and `retryCount` whenever it appends a new portal, so the overlay's arrival is scanned at once; a video tap with controls missing gets a fresh retry budget (an overlay that exists before its buttons); and a scan that moves in new YouTube controls while a hide is pending restarts the 1.2 s timer (`controls-arrived`).

### 3.11 Stuck YouTube fullscreen state (v0.3.5)

YouTube draws its own fullscreen panel (`player-fullscreen-controls`: like / share row, thumbnail stack, related strip) while its player reports `isFullscreen()`. It leaves that state when it hears `webkitendfullscreen`, which Onlyu swallows on a fullscreen → PiP switch and which WebKit does not always send. Inline, the panel then covers the title and comments and the fullscreen button reads "Exit full screen". Which of the two paths caused the reported case is not yet known.

- `reconcileFullscreenState(reason)` calls `#movie_player.setFauxFullscreen(false)` only on a video page, when YouTube reports fullscreen, the video is inline, no PiP is wanted / being decided / being dropped, and 1.5 s have passed since the last fullscreen request or `webkitbeginfullscreen`. `fullscreenVideo` is cleared first, because YouTube can pause the video while `document.fullscreenElement` is set. No fake `webkitendfullscreen` is sent.
- It runs on a video tap (before the controls appear), 300 ms after PiP or fullscreen ends, and on the 2 s sweep. It logs `fullscreen: YouTube still thought it was fullscreen; reset (<reason>)`.
- CSS also hides `player-fullscreen-controls`, which covers the time before a reset and an open PiP.
- Confirmed by the user on the phone (build 56, 2026-12-25); no Diagnostics log was reviewed.

### 3.8 v0.2.4 performance pass (app v0.7.0)

Reduced main-thread work during playback while keeping the PiP button and spacing intact:

- `MutationObserver` callbacks throttle `allowPiPAll()` to once per 500 ms and only schedule a placement check (200 ms debounce) without measuring layout. Layout measurement runs on explicit sweeps, navigation/play events, insertion and the 250 ms post-insertion check (which skips the broad `*` scan).
- The broad `scope.querySelectorAll('*')` fallback scan for custom-element controls is throttled to once per second unless an explicit sweep forces it.
- The periodic sweep interval moved from 1.2 s to 2 s.

---

### 3.12 Unchanged top row is left alone (v0.3.6, build 59)

`placeTopControls` returns early while the portal, its parent, its children, their inline styles and the player size are the same as after the last pass, the autoplay, CC and settings buttons are all in it, and no element has been added to or removed from the page. Text-only mutations (the time display) do not count. Forced scans, navigation and resize always do the full pass, and a press in the player marks the row changed. The changed mark is cleared only by a pass that rescans (at most every 2 s), so a re-rendered button is not forgotten. The hit test now runs only after a pass that found or moved a control, or through `__onlyuTopControls.hitTest()`, so a logged `hit test` line can date from when the row was hidden.

### 3.13 The native player takes full screen (v0.3.9, build 70)

YouTube's pull-down on the title asks for full screen (`requestFullscreen`) while the native player covers the video. iOS's player then opened on the paused web video, frozen. Every way in (`requestFullscreen`, `__onlyuFs.enterFullscreen`, the video's `webkitEnterFullscreen` / `webkitEnterFullScreen`, and `webkitSetPresentationMode('fullscreen')`) now asks `__onlyuNativePlayer.fullscreen()` first. When it returns true the web video is left alone, `document.fullscreenElement` stays null and YouTube's fullscreen state is reset (§3.11). Logged as `fullscreen: handed to the native player`.

## 4. `ui-cleanup.js` — injected at document end, all frames

Goal: remove web-only clutter that breaks the "native app" feel. None of this is playback-critical.

**Status (v0.6.2, Phase 2 + header fix + preview guard):** the module injects the hide-style `<style id="onlyu-cleanup-style">` for the "Open in YouTube app" banners/promos (first two groups), **backup selectors for leftover ad containers** (third group: `ytd-ad-slot-renderer`, `ytd-companion-slot-renderer`, `ytd-promoted-sparkles-web-renderer`, `ytd-display-ad-renderer`, `ytd-promoted-video-renderer`, `ytd-in-feed-ad-layout-renderer`, `ytm-companion-slot`, `ytm-companion-slot-renderer`, `ytm-ad-slot-renderer`, `ytm-promoted-video-renderer`), appends `html { color-scheme: dark !important; }`, sets `<html dark>` (re-applied on `yt-navigate-finish` / `yt-page-data-updated` and whenever YouTube removes the attribute), and only acts on YouTube hosts (`youtube.com`, `*.youtube.com`, `youtu.be`). Settings and merch shelves are Phase 6 work. The CSS selectors below are *candidates* until verified on the device with Web Inspector, and the rules are hide-only so an unknown selector is harmless.

**"Open App" header pill (added v0.4.0):** the pill has no stable tag or class, so `hideOpenAppButtons()` scans clickable elements (`a, button, yt-button-renderer, yt-button-shape, tp-yt-paper-button, [role="button"]`), matches visible text `Open App` / `Open in app` / `Get the app` (or an `aria-label` ending in `open … app`) up to 24 characters, and requires the element to be in the header area (`rect.top` in −10…160 px, width > 0 and < 260 px, height > 0 and < 90 px) so content cards are never hit. Matches get `data-onlyu-hidden="1"` (CSS `display: none !important`), and up to three enclosing `*BUTTON*` wrappers smaller than the same size limits are marked too. Re-swept (750 ms debounce, at most one header scan per second) on `MutationObserver` child-list changes and applied immediately on YouTube navigation events; the pill scan is scoped to the header element and falls back to `document` if no header selector matches; verified by `scripts/tests/ui-cleanup.test.mjs`.

**Thumbnail / preview video guard (added v0.5.0):** thumbnails must never start playing video. A `<video>` is considered the real player only when it has class `html5-main-video` or is inside `#movie_player`, `.html5-video-player`, `#shorts-player`, `ytm-shorts-player` or `ytd-reel-video-renderer`; that includes the miniplayer. Every other `<video>` is neutralised three ways: (1) `HTMLMediaElement.prototype.play` is wrapped at document end — calls on non-player videos call `stopThumbnailVideo()` and return `Promise.resolve()` without starting playback; (2) a capture-phase `play` listener pauses any preview that started another way; (3) `apply()` and the periodic sweep pause preview videos, clear `autoplay`, set `loop=false`, `muted=true`, reset `currentTime` to 0 and mark them `data-onlyu-preview="1"`. Non-video media and non-YouTube hosts are untouched.

v0.6.0 (app v0.4.6) fix: the first implementation missed the home-feed scroll preview because (a) `.html5-video-player` was in the allowed main-player selector and YouTube wraps inline previews in that class too, and (b) the preview is also delivered as animated WebP/AVIF thumbnails (`i.ytimg.com/an_webp/<id>/…`, `an_avif`, `video-preview`, `an_gif`) in `<img>`/`<source>`/`<video>`). Now the main player must be inside `#movie_player` or a Shorts player container and NOT inside a preview container list (`ytd-video-preview`, `#video-preview-container`, `ytm-video-with-context-renderer`, `ytm-media-item`, `yt-thumbnail-view-model`, feed item renderers, …). Animated thumbnails are swapped to `https://i.ytimg.com/vi/<id>/hqdefault.jpg` (srcset removed) or stopped for `<video>`; the sweep scans `currentSrc` too and the MutationObserver watches `src`/`srcset`. Each blocked preview video / frozen thumbnail is logged once as `blocked preview video: <dom path>` / `froze animated thumbnail: <dom path>`.

v0.6.1 (app v0.4.7) fix: the preview-container exclusion matched the watch-page `#movie_player` on mobile (device log 15:21:21), so the real video was paused/muted and marked as a preview. `isMainPlayerVideo` is now a pure whitelist of `#movie_player` and the Shorts player containers; excluded preview containers are documented only.

v0.6.2 (app v0.7.0) performance pass: the "Open App" pill scan is scoped to the header (falling back to `document`), mutation sweeps are debounced to 750 ms with at most one header scan per second, the document-wide `<img>` `currentSrc` scan is throttled to every 5 s (still immediate on navigation/apply), and the observer only watches `<html dark>` attributes plus child-list changes (no longer waking on every `img src`/`srcset` rewrite in the feed).

v0.6.3 (build 59): a mutation sweep searches only the newly added elements for preview videos and animated thumbnails. The whole page (videos, animated sources and every `<img>` `currentSrc`) is checked at most every 5 s, on navigation, and when more than 200 elements piled up. A capture-phase `load` listener freezes a reused `<img>` that turns animated.

v0.6.4 (build 72): YouTube builds mobile feed previews as `ytm-video-preview … #movie_player`, which the whitelist allowed. A video inside `ytm-video-preview` or `#video-preview-portal` is now refused before the whitelist is checked. This is the backup for §1.8; it refuses playback but does not stop the requests. Only these two containers are excluded (a broad list blocked the real player in v0.6.0).

### 4.1 Stylesheet

Inject (once) a `<style id="onlyu-style">` with rules grouped by purpose:

| Group | Candidate selectors (verify on device) |
| --- | --- |
| "Open in YouTube app" banners/interstitials | `ytm-smart-app-banner`, `#smartbanner`, `ytd-smart-app-banner-renderer`, `.smartbanner`, `ytm-promo-shelf-renderer` app promos |
| Feed ad containers (backup to pruning) | `ytd-ad-slot-renderer`, `ytd-companion-slot-renderer`, `ytd-promoted-sparkles-web-renderer`, `ytd-display-ad-renderer`, `ytd-promoted-video-renderer`, `ytm-companion-slot`, `ytd-in-feed-ad-layout-renderer` |
| Promo/consent dialogs | `ytd-popup-container tp-yt-paper-dialog` matching known copy (click dismiss in JS instead of blind hiding), `ytd-mealbar-promo-renderer` |
| Merch / ticket / shop shelves (optional) | `ytd-merch-shelf-renderer`, `ytd-ticket-shelf-renderer` |


### 4.2 Behaviour

- Force the dark theme where possible (verify what YouTube's mobile web reads: `prefers-color-scheme`, `html[dark]`, cookie `PREF`). The native shell already uses dark appearance and a black background, so the worst case is a brief mismatch.
- Respect consent/compliance dialogs: never auto-accept legal consents; only dismiss "open app" and promo dialogs.
- Optional click-dismiss logic for dialogs that cannot be hidden by CSS alone (find button whose text matches `Not now|No thanks|Dismiss|Close|Skip`).

### 4.3 Failure modes / verification

- Home feed blank or missing sections → a selector is too broad; narrow to the ad/promo elements.
- Sign-in broken → cleanup must not touch accounts.google.com; scope selectors so they never match on Google domains (check `location.hostname` before running).

---

## 5. `queue-bridge.js` — injected at document end, all frames

Goal: put YouTube Premium's two queue actions at the top of every video's three-dot menu, tell the native side what is playing / when a video ends, and expose the small helper API the native queue drives. **Shorts are ignored entirely** (no Shorts-specific code or selectors). **v0.3.0** (introduced in v0.2.0, app v0.6.0 build 20).

Only the top frame on a YouTube host (`youtube.com`, `youtube-nocookie.com`, `youtu.be`) is active; sub-frames and other hosts (Google sign-in, etc.) post only `scriptInstalled` and set `window.__onlyuQueue = { version, passive: true }`.

### 5.1 Queue actions in the three-dot video menu

Mirrors the YouTube Premium mobile app: tapping ⋮ on a video opens the bottom sheet, whose **first two rows** are now **"Play next in queue"** (`playlist_play` icon) and **"Play last in queue"** (`playlist_add` icon), followed by YouTube's own rows.

- **Context capture** — a capture-phase document `click` listener watches `button[aria-label="More actions" | "Action menu"]`. The video is resolved from the nearest renderer ancestor (see table) or, for the watch page action bar (`yt-compactify-video-action-bar-view-model` / `ytm-slim-video-metadata-section-renderer`), from the currently playing video. Every press replaces the remembered video, including with none (channel, playlist), which also clears our rows from an open sheet. It is kept for 15 s (`MENU_CONTEXT_TTL_MS`) for the sheet to appear, and cleared after a queue action. Injected rows keep the video they were built for, however long the menu stays open.
- **Sheet detection** — open wrapper: `.ytSpecBottomSheetLayoutContentWrapper`, `ytm-menu-popup-renderer` or `tp-yt-paper-dialog` (visible). Inside it:
  - *New list style*: `yt-list-view-model[role="menu"]` → rows are `yt-list-item-view-model` (sometimes wrapped in `toggleable-list-item-view-model`; the wrapper is unwrapped so the injected row is a plain `yt-list-item-view-model`). Clickable `button/a[role="menuitem"]`; title `span.ytListItemViewModelTitle`; leading `c3-icon svg`.
  - *Old bottom-sheet style* (related rows): `.bottom-sheet-media-menu-item` > `ytm-menu-navigation-item-renderer` > `ytm-menu-item` > `button.menu-item-button` (icon + `span.ytAttributedStringHost`).
- **Marker check** — a sheet is enhanced only when a fresh context exists **and** at least one non-Onlyu row's label is a video-menu marker: `save to watch later`, `save to playlist`, `download video`, `not interested`, `remove from queue`, `don't recommend channel`, `report`, `save`, `share`. Playlist pickers, share sheets and description sheets are left untouched (and any stale Onlyu rows are removed).
- **Injection** — clones a YouTube row (so styling/height/ripple match), tags it `data-onlyu-queue-action="next" | "last"`, replaces `<a>` with `<button type="button" role="menuitem">` (`ytButtonOrAnchorAnchor` class swapped for `ytButtonOrAnchorButton` so a signed-out anchor template can never navigate), sets the title text and replaces the SVG `<path d>` with the Material `playlist_play` / `playlist_add` path. Both rows are inserted before the first original row (next, then last).
- **Sheet height** — YouTube sets an inline `max-height` on the wrapper sized to its own row count, which clipped the injected rows. `enhanceEntry` sets `wrapper.style.maxHeight = 'none'` (and on the list element) so the sheet grows upward; verified live on m.youtube.com (host stays pinned to the bottom).
- **Re-render safety** — runs from a `MutationObserver` (200 ms debounce) and a 1000 ms `setInterval` sweep; `enhanceOpenSheets()` returns immediately when no menu context was recorded, so playback mutations do not query the DOM; never duplicates rows (checks the first two children and the wrapper's `data-onlyu-queue-for` video id).
- **Tap** — the injected button's capture click handler stops propagation, posts `{ type: "queue", action: "addNext" | "addLast", video }`, logs `queued (addNext|addLast): <id> "<title>"`, clears the context and closes the sheet by clicking the visible `ytw-scrim` (fallback `.ytSpecBottomSheetLayoutScrim`, `tp-yt-iron-overlay-backdrop`, `[class*="BottomSheetLayoutScrim"]`).

DOM table (verified live 2026-12-19, mobile web, iPhone UA):

| Piece | Selector |
| --- | --- |
| Three-dot buttons | `button[aria-label="More actions"]` (watch bar, home lockup), `button[aria-label="Action menu"]` (related rows) |
| Home-feed renderer | `yt-lockup-view-model` > `.ytLockupViewModelHost.content-id-<videoId>`; title `a.ytLockupMetadataViewModelTitle`; channel first `.ytContentMetadataViewModelMetadataText`; duration first `.ytThumbnailBottomOverlayViewModelBadgeContainer .ytBadgeShapeText` |
| Related-row renderer | `ytm-video-with-context-renderer` > `ytm-media-item`; title `h3.media-item-headline`; channel `.ytmBadgeAndBylineRendererItemByline .ytAttributedStringHost`; duration `ytm-thumbnail-overlay-time-status-renderer .ytBadgeShapeText` |
| Other renderers scanned | `yt-video-with-context-renderer`, `ytm-compact-video-renderer`, `ytm-video-renderer`, `ytm-grid-video-renderer`, `ytm-playlist-video-renderer`, `ytm-playlist-panel-video-renderer`, `ytm-rich-item-renderer`, `ytd-rich-item-renderer`, `ytd-video-renderer`, `ytd-compact-video-renderer`, `ytd-grid-video-renderer`, `ytd-playlist-video-renderer` |
| Video id fallback | `a[href*="watch?v="]` / `a[href*="/shorts/"]` / `youtu.be/` link, then `[class*="content-id-<id>"]` |
| Main player | `#player-container-id.sticky-player #movie_player` (YouTube hoists both the watch player and the feed hover-preview player into a body-level `#player-container-id`; only the watch/mini player's container carries `sticky-player`), or `ytm-watch #movie_player` |
| Preview / Shorts players (ignored) | `ytm-video-preview`, `#video-preview-portal`, `#video-preview-container`, `#player-container-id:not(.sticky-player)`, `ytm-shorts-lockup-view-model`, `ytm-shorts-player`, `#shorts-player`, `ytd-video-preview`, `ytm-reel-item-renderer` |
| Watch metadata | `#movie_player.getVideoData()` (`video_id`, `title`, `author`), `getPlayerResponse().videoDetails`, `ytInitialPlayerResponse.videoDetails`, `video.duration`, title `location.href` `v=` |
| Watch action bar | `yt-overflow-menu-button-view-model` inside `yt-compactify-video-action-bar-view-model` inside `ytm-slim-video-metadata-section-renderer` |
| Sheet wrapper | `.ytSpecBottomSheetLayoutContentWrapper`, `ytm-menu-popup-renderer`, `tp-yt-paper-dialog`; scrim `ytw-scrim` |

Video payload sent to native: `{ videoId, title, channel, duration (seconds), thumbnailURL }` with `thumbnailURL = https://i.ytimg.com/vi/<id>/hqdefault.jpg`.

### 5.2 Player events, navigation and helper API

- Media events are captured at `document` (capture phase) and filtered to the **main** player's video (`playing`, `pause`, `ended`, `ratechange`, `timeupdate` throttled to 5 s). Each posts `{ type: "player", event, videoId, title, channel, currentTime, duration, rate }`; `playing` also emits `videoChanged` if the video id differs from the last reported one. The id is the player's own; `ended` falls back to the last video seen playing, and only then to the address, which can already name the next video. Title, channel and duration are left out while the player still holds another video.
- Navigation: a 1000 ms sweep compares `location.origin + pathname + search` (the hash is ignored — YouTube appends `#bottom-sheet` while a menu is open, which is not a navigation). On change it posts `{ type: "navigation", url }`, resets the reported video and posts `videoChanged` after 500 ms and 1800 ms so SPA switches are reported once the player settles. The initial URL posts one `navigation` at load.
- `window.__onlyuQueue` (v0.3.0):

  | Function | Behaviour |
  | --- | --- |
  | `upNext()` | The id of the video YouTube would autoplay next (`getWatchNextResponse()` autoplay set), or `null`, also while that response still describes the previous video (v0.4.0). |
  | `probe(id)` | `'playing'`, `'ready'` (loaded, paused), `'failed'` (`playabilityStatus` is not `OK`) or `'loading'`. |
  | `getState()` | `{ videoId, title, channel, currentTime, duration, rate, paused, href }`. |
  | `sweep()` | Runs the navigation check + sheet enhancement now (diagnostics/testing). |
  | `version` | `"0.3.0"`. |


### 5.3 Interaction with YouTube playlists/autoplay

- Native queue empty → native ignores `ended` and lets YouTube autoplay/playlists behave exactly as before.
- Native queue active → `QueueCoordinator` decides (ARCHITECTURE §7). A video opened outside the queue becomes its current item, and the queue continues afterwards.
- A video back in the feed that is already in the queue is moved to the requested slot rather than duplicated (`QueueStore.add`).

### 5.4 Failure modes / verification

- **YouTube renames the menu markup** → no queue rows appear; diagnostics logs nothing or `enhance sheet failed: …`. Update the selectors at the top of the script; `queue-bridge.test.mjs` covers both new (`yt-list-view-model`) and old (`.bottom-sheet-media-menu-item`) variants plus the watch action bar (`toggleable-list-item-view-model`).
- **Sheet wrapped in a new container / different scrim** → the menu is not found or does not close after tapping; add the selector to `SHEET_WRAPPER_SELECTOR` / `closeSheet`.
- **Signed-out templates are `<a href>`** → the injected row is always rebuilt as a `<button type="button" role="menuitem">` so tapping never navigates to the Google sign-in page.
- **Hover-preview player mistaken for the watch player** → would report bogus `nowPlaying`/`ended` events; guarded by the `sticky-player` container check and covered by `queue-bridge.test.mjs`.
- **Duplicate messages from iframes** → only the top frame runs the logic.
- **Tapping an injected row twice quickly** → the second tap within 600 ms posts nothing.
- Harness: `node scripts/tests/queue-bridge.test.mjs Onlyu/Scripts/queue-bridge.js` (part of `scripts/test-scripts.sh`), and the live checks against m.youtube.com via headless Edge + CDP described in the Phase 5 work log.

---

## 6. `miniplayer.js` — injected at document end, top YouTube frame only

Goal: the YouTube-app behaviour of swiping down from a playing video to shrink it into a
floating card at the bottom-right, with playback continuing while the rest of YouTube is used.
This is **not** Picture-in-Picture (that is `fullscreen.js` + iOS's system player); it is an
in-page card.

How YouTube's own players do it:

- **Desktop web:** right-click → *Miniplayer* reparents the same `#movie_player` into
  `ytd-miniplayer` (fixed bottom-right). We verified this live: `ytd-miniplayer` becomes
  `display:flex`, `ytd-app.miniplayerIsActive` is set, and the player element moves into the card.
- **WebKit's player** ships the visuals either way: `movie_player.setMinimized(true)` adds
  `ytp-player-minimized` to the player root and shows `ytp-miniplayer-ui` (scrim, close,
  play/pause, previous/next, progress, expand-to-watch-page). The host page positions the player.
- **The iOS YouTube app** uses native UIKit for its miniplayer, which a web wrapper cannot reuse.

The mobile web client does **not** mount `ytd-miniplayer`, but it does give the watch player a
body-level container (`#player-container-id.sticky-player`), so Onlyu builds the card itself on
top of WebKit's minimized player.

**Status (v0.7.0 + v0.7.1 + v0.7.2 — ✅ confirmed working on device 2026-12-20):** the card shows only the video and two YouTube-app-style buttons (pause/play top-left, close top-right), rendered as large 33vh translucent dark circles; all watch chrome is hidden; the glyph shows pause while playing and play while paused, and tapping resumes/pauses. Lessons recorded: the card-mode hide rule must never target `.onlyu-miniplayer-controls`; mobile watch chrome needs its own selectors beyond `.ytp-*` and must out-specify `fullscreen.js`'s `:has()`/portal `!important` rules; card playback state must come from the tracked `state.cardPlayer`/`state.cardVideo` (not selector-dependent `getMainPlayer()` alone) with the `<video>` authoritative and document-capture media listeners for replaced videos.

**v0.7.5 — watch-next chips bar scrolls away — ✅ confirmed working on device 2026-12-21 (user: "Awesome job that worked"):** v0.7.4 targeted `ytm-chip-cloud-renderer.chip-bar.chips-fixed-positioning`, but YouTube applies `chips-fixed-positioning` and `chips-visible` to the **outer** `ytm-related-chip-cloud-renderer` (which wraps the chip bar). YouTube's mobile CSS makes that outer node `position: sticky; top: calc(56.25vw + 96px); height: 0; opacity: 0; z-index: 20; transform: translateY(0)`, switches it to `position: fixed; left/right: 0` when fixed-positioned, reveals it with `translateY(-48px)`, and opens a 48 px slot with `.related-chips-slot-wrapper.slot-open { transform: translateY(-48px) }`. The rule now targets `html:not(.onlyu-miniplayer) body:not(.page-shorts) ytm-related-chip-cloud-renderer`, forcing `position: static`, `height: auto`, `opacity: 1`, `pointer-events: auto`, `transform: none`, `z-index: auto` and neutralised offsets/transitions, and neutralises the transforms on `.related-chips-slot-wrapper` (including `.slot-open`). The chips row is now a normal always-visible in-flow row at the top of the related section and scrolls with the page; card and Shorts are untouched. No native changes; harness `miniplayer.test.mjs` §12b checks the outer target, in-flow properties and slot-wrapper override, and that no rule targets the inner chip-bar. **Lessons:** (1) match the node that actually carries YouTube's state classes — the inner `ytm-chip-cloud-renderer.chip-bar` is only presentational; `chips-fixed-positioning`/`chips-visible` live on the wrapping `ytm-related-chip-cloud-renderer`; (2) a sticky/fixed element's flow height is reserved by its wrapper (`.related-chips-slot-wrapper` + `.slot-open`), so undoing pinning means forcing the outer node static with `height: auto`, `opacity: 1`, `pointer-events: auto` and neutralising both transforms; (3) confirm the selector against the live mobile DOM/stylesheet (`ytmweb` bundle + stylesheet) instead of guessing from the inner markup; (4) the v0.7.4 mistake showed up as "no change at all" on device because the rule matched zero elements — the harness now asserts the outer target and the absence of a rule for the inner chip-bar.

**v0.7.4 — watch-next chips bar attempt (superseded by v0.7.5):** targeted `ytm-chip-cloud-renderer.chip-bar.chips-fixed-positioning`; that inner element never receives those classes, so the bar stayed pinned. Kept for history only.

**v0.7.3 — watch player scrolls away — ✅ confirmed working on device 2026-12-21 (the user then reported only the chips row was still pinned):** YouTube's mobile watch page ships `#player-container-id.player-container.sticky-player` and its stylesheet pins it with `.player-container.sticky-player { position: fixed; top: 48px; left/right: 0; z-index: 2 }`. In Onlyu's full-screen watch view that left the player (and the top-controls portal/chevron inside it) at the top of the screen while the title, description and comments scrolled underneath. `miniplayer.js` now adds `html:not(.onlyu-miniplayer) body:not(.page-shorts) #player-container-id.sticky-player` rules that restore YouTube's base in-flow geometry (`position: absolute; top: 48px; height: auto`) and neutralise the inline `top`/`height`/`transform`/`transition` YouTube writes on scroll (with `header-in-player` keeping `top: 0`). The player stays aligned with the watch page's existing player placeholder and scrolls under the 48 px header and out of view; playback continues. The `:not(.onlyu-miniplayer)` guard leaves the fixed bottom-right card untouched and `body:not(.page-shorts)` leaves Shorts pinned. No native changes; harness `miniplayer.test.mjs` §12b checks the rule and exclusions. **Lessons:** the watch player is a body-level `#player-container-id` child (not inside `ytm-watch`), and `#player-container-id.sticky-player` is pinned by YouTube's own always-on `position: fixed` rule, not by a scroll handler; YouTube's base `.player-container` is `position: absolute; top: 48px` with the space already reserved inside `ytm-watch` (`.player-placeholder-wrapper`), so restoring that base rule makes the player scroll away without leaving a gap. Inline `top`/`height`/`transform` written during scroll must be overridden with `!important`. The chips row is a separate sticky/fixed mechanism (v0.7.5) — unpinning the player does not affect it.

**v0.7.2 — chevron works on paused videos — ✅ confirmed working on device 2026-12-20 (user: "Awesome job that worked great"):** the entry gate changed from "must be playing" to "playing, paused or buffering". Ended, cued and unstarted players are still refused with `not-playable`. Entering does not call `play()` or `pause()`, so the paused frame stays paused at the same position and the card renders its Play glyph from the real `<video>` state; the existing card button resumes playback through `player.playVideo()` / `video.play()`. No native changes. Harness §3 + §3b cover cued/ended refusal and chevron entry → paused card → Play resumes inside the card; manual checks 8.4a–8.4b. Installed on the paired iPhone (build succeeded, script v0.7.2 in the app bundle); user confirmed paused entry with the video staying paused and the card's Play button resuming inside the card. The ended/cued refusal is covered by harness §3 (manual check 8.4b remains optional).

**v0.7.1 — play/pause glyph state fix:** `cardPlaybackInfo()` resolves the tracked `state.cardPlayer` / `state.cardVideo` first (falling back to `getMainPlayer()`), treats the `<video>` as authoritative (`!paused && !ended`) with player state `1|3` as fallback when no video node exists, and the button's initial glyph is rendered from that state instead of a hardcoded pause icon. `pauseGlyphState` resets on close, and document-level capture listeners (`play`, `playing`, `pause`, `ended`) keep the glyph in sync even if YouTube swaps the `<video>`. Each glyph transition logs `card button → pause|play (video= paused= ended= playerState=)`. Harness §12c–e cover playing→pause glyph, pause event→play, tap resume/pause, selector loss (no `sticky-player`), replaced video events and close/re-enter state.

**v0.7.0 — YouTube-app-style card (video + two buttons only):** while `html.onlyu-miniplayer` is set, all watch-page chrome is hidden (`#player-control-overlay`, `.player-controls-content`, `.player-controls-background*`, the top-controls portal with autoplay/CC/gear/chevron/PiP, `.ytp-miniplayer-ui`, settings/popups, and any sibling overlay of `.html5-video-container`), with selectors specific enough to beat `fullscreen.js`'s `:has()`/portal `!important` rules. The card's own controls always render (even if YouTube mounts `.ytp-miniplayer-ui`) in a fixed body-level layer (`z-index: 2147483600`): two 33vh translucent dark circles (`rgba(0,0,0,0.55)`, inset 3.5vh), pause/play top-left and close top-right, with large white glyphs. Fixes a bug where the card-mode hide rule also matched `.onlyu-miniplayer-controls`, so the buttons never showed. Native: card corner radius 18pt continuous, watch WKWebView opaque black. Harness `miniplayer.test.mjs` §12b covers the CSS, stacking and two-button count; all harnesses + build green, device check pending.

**Status (v0.6.1, app v0.9.9, build 32 script update — ✅ confirmed on device 2026-12-20):** the **chevron button is the only entry point** (the swipe
and its native recognizer are removed). The chevron joins the top-controls portal from
fullscreen.js v0.2.6 (`user scripts §3.9`); the portal lookup accepts it under the player
container / overlay too. Confirmed on device for v0.4.1 (build 27, 2026-12-20): tapping the
chevron opens the card without showing the scrub bar; CC / settings / autoplay / PiP each run
their own action. v0.6.0 (build 32) Stage 2 dual-webview flow confirmed on device; v0.6.1
card-body tap expands again without interfering with controls, confirmed on device.

### 6.0 Changes in v0.6.1 (build 32 script update) — card-body tap expands ✅ confirmed on device

**Problem:** the `.onlyu-miniplayer-tap` overlay div was appended inside `#movie_player`, whose
stacking context is below `#player-control-overlay` and its full-width touch surface
(`div.player-controls-background`). In the Stage 2 card the tap surface fills the card viewport,
so taps on the card body were consumed by YouTube and never reached our div. Controls above the
surface (portal autoplay/CC/gear, Onlyu pause/close) still worked.

**Fix:** remove the overlay div and detect the tap at window capture, which runs before
YouTube's handlers:

- Listen in capture phase on `window` for `pointerdown`/`pointerup`/`pointercancel` (plus a
  `touchstart`/`touchend`/`touchcancel` fallback when no pointer gesture owns the press, and a
  `click` fallback for synthetic/accessibility clicks). A tap = same pointer, movement ≤ 12 px,
  duration ≤ 600 ms, point inside `state.cardPlayer`'s rect (or the viewport if unavailable).
  Only active while `state.active`; pointer/touch and click are deduped for 700 ms.
- **Control taps are never intercepted:** if the target (or an ancestor within 32 levels) is an
  interactive/control node, `handleCardTap` returns without `stopPropagation`/`preventDefault`,
  so the control's own handler runs exactly as before. Recognised controls: any `button`, `a`,
  `input`, `select`, `textarea`, `label`, `summary`, `yt-button-shape`, `ytm-button`,
  `ytm-settings-button`, captions toggle buttons, `tp-yt-paper-dialog`/`tp-yt-paper-menu`;
  roles `button`, `menu`, `menuitem`, `menuitemradio`, `menuitemcheckbox`, `tab`, `slider`,
  `switch`, `option`; `contenteditable`; `data-onlyu-top-kind` (portal autoplay/CC/gear),
  `data-onlyu-pip-button`, the chevron attribute; classes `.onlyu-miniplayer-controls`,
  `.onlyu-mini-pause`, `.onlyu-mini-close`, `.ytp-miniplayer-ui`, YouTube miniplayer close /
  expand buttons, `.ytp-popup`, `.ytp-settings-menu`, `.ytp-panel-menu`, `.ytp-panel`,
  `.ytp-menuitem`, `.ytp-play-button`, `.ytp-pause-overlay`, `.ytp-subtitles-button`,
  `.ytp-settings-button`.
- **Open menu guard:** if any visible `.ytp-popup`, `.ytp-settings-menu`,
  `tp-yt-paper-dialog` or `[role="menu"]` is in the DOM, a tap is ignored (the first tap
  dismisses the menu; a second tap on the body can expand).
- Otherwise the tap is ours: `stopPropagation()`/`preventDefault()` on that event only, log
  `card tap expand (<how>)`, and call `expand('card-tap')` (posts `closed` with
  `action:"expand"`; native grows the watch web view back to full screen). Ignored control taps
  log at debug, throttled to 1 s: `card tap ignored (<how> control=<tag.class>)`.
- `fullscreen.js` no longer lists `.onlyu-miniplayer-tap` in its control guards.

Harness: `miniplayer.test.mjs` §13–13e cover body tap via pointerup → expand + native action +
stop/prevent, no overlay div, negative tests for autoplay/CC/gear portal children, Onlyu
pause button and its glyph, YouTube play button (event untouched), open-menu guard, drag,
outside-card tap, inactive tap, click fallback and touch fallback with click dedupe.

### 6.0c Changes in v0.7.10 (build 71) — card after a native failure

YouTube drops `sticky-player` from the player container in a card-sized viewport, so a page that
native shrank first (its own player was on the card and failed) answered `no-player` and showed a
cropped page. On `/watch` the container's player is now found without that class.

### 6.0b Changes in v0.7.8 (build 59) — less repeated work

- The chevron asks `fullscreen.js` to place the row only when it was just created, moved, or has not been placed.
- With the card up, a mutation applies the card at once, then at most every 100 ms with a trailing run. A lost player still closes the card at once.
- The browse-page `scroll` listener is gone; the browse position is recorded on navigation only.

### 6.0a Changes in v0.7.7 (build 54) — card drag guard

The native shell drags the card between corners (ARCHITECTURE.md, Miniplayer). The card moves
with the finger, so the page may see almost no movement and take a quick flick for a tap; native
cancellation may not reach WebKit's own touch handling either.

- `window.__onlyuMini.setDragging(true)` drops the press in progress. While dragging, and for
  400 ms after `setDragging(false)`, `handleCardTap` does nothing and the window-capture click
  listener swallows clicks, including Pause and Close.
- `exit()` clears the state, and a 10 s timeout covers a missed `false`.
- Harness: `miniplayer.test.mjs` §23. WebKit's touch handling can only be checked on the phone
  (TESTING.md §29).

### 6.0 Changes in v0.6.0 (build 32) — Stage 2 dual-webview miniplayer ✅ confirmed on device

**Confirmed on device (build 32, 2026-12-20):** the user reported the full flow works perfectly — home stays intact behind the video, chevron shrinks the watch web view into the card, tapping the card expands the same player in place, close/back returns to home unchanged. Observed log path: `browse tap → openWatch <id>`, `open <id> (browse-tap)`, `card active`, `miniplayer card frame WxH`, `card closed (expand)`, `expanded watch view (miniplayer-expand)`.

Build 31 logs proved single-webview return-to-home destroys the player: on `history.back()` to
home YouTube removes the watch `#movie_player` (`card player node replaced and tracked player
gone`) and the adopted home player is a 0-height preview box that later plays another video.
Stage 2 therefore stops navigating the watch page at all:

- **Browse web view** stays on home/browse. `watch-router.js` (new, top frame) intercepts taps on
  `/watch` anchors in capture phase and posts `openWatch`; native opens the **watch web view**
  full-screen over it. Browse DOM/scroll never change.
- **Watch web view** is created on demand with `/watch?v=<id>` (role bootstrap
  `window.__onlyuRole = "watch"`). Same scripts/configuration, shared cookies.
- **Miniplayer = native frame resize.** `miniplayer.js` v0.6.0 `enter()` only adds
  `html.onlyu-miniplayer` and posts `{type:"miniplayer", state:"active"}`. Native animates the
  watch web view frame from full-screen to the card frame (bottom-right, `min(58vw,300px)` at
  16:9, landscape `min(34vw,280px)`, right max(12,safe), bottom 64+safe, corner radius 12).
  Card CSS now fills the card-sized viewport: container fixed inset 0 at `100vw x 100vh`, player
  absolute 0 0 at 100% x 100%; visibility forced as in v0.5.3. The watch page and `<video>` are
  the same DOM — playback never stops and the home page underneath was never touched.
- **Tap card → in-place expand.** `expand()` exits card mode and posts closed with
  `action:"expand"`; native grows the same watch web view back to full-screen (no navigation,
  no re-buffer; watch page scroll/layout intact). The tap is detected at window capture (see
  v0.6.1 above; the v0.6.0 `.onlyu-miniplayer-tap` overlay was below YouTube's touch surface
  and did not receive card-body taps). Close posts `action:"close"`; native stops
  playback and removes the watch web view, revealing the untouched browse page (same scroll).
- **Watch back/home links:** watch-router.js swallows the watch page's Back control and Home/logo
  link and posts `watchExit`; native dismisses the watch web view. Native left-edge pan also
  dismisses, and a history back/forward leaving `/watch` is cancelled and dismissed.
- **Route changes inside the watch view** (auto-advance/next/related) keep the card active and
  update `state.videoId`; the previous "watch navigation closes the card" rule is gone.
- Stage 1 return helpers (`returnToBrowse`, in-app Home click, scroll restore, route expansion)
  are no longer called and can be removed in the Phase 6 cleanup; `card home:` diagnostics only
  apply if the card is ever active off-watch.
- Harness: `miniplayer.test.mjs` updated for Stage 2 (no navigation on enter/expand, native
  expand/close actions, auto-advance keeps card, viewport-filling CSS); new
  `watch-router.test.mjs` (browse openWatch interception, watch back/home → watchExit, off-host).

### 6.0 Changes in v0.5.3 (build 31) — card visible on home, tracked player, home diagnostics

Build 30 device logs: `history.back()` returned home in-app (`returned to browse /`, card active,
no reload), then `card video changed uRXy… → DiV…` one second later and the card was not visible
on home. The card CSS never forced `display`/`visibility`/`opacity`, so YouTube hiding the sticky
player container on browse pages made it invisible. The video-id change suggests the home feed's
inline preview player was being picked up by `getMainPlayer()`.

- **Forced visibility.** Card CSS adds `display: block !important; visibility: visible !important;
  opacity: 1 !important; pointer-events: auto !important` to the container; `display: block /
  visibility: visible / opacity: 1` to `#movie_player` and to its `<video>`. `applyCard()` also
  re-asserts the same inline `!important` properties on the container, player and tracked video
  (`forceCardVisible`) on every sweep/mutation so YouTube re-renders cannot hide them.
- **Tracked card nodes.** `enter()` snapshots `state.cardContainer` / `state.cardPlayer` /
  `state.cardVideo`. `applyCard()` keeps using those nodes while they are still in the document
  and logs `card player node replaced in DOM; keeping the tracked player (current=<el> video=…)`
  (same for the container) once; if the tracked node is gone it adopts the current one with a
  warning. `exit()` un-minimizes the tracked player. Video-id changes are read from the tracked
  player and log `src=<currentSrc>`, so a feed preview player cannot hijack the card's video.
- **Home diagnostics.** While active on a browse page, once per 2 s: `card home: display=… vis=…
  op=… rect=x,y wxh player=SAME|REPLACED mainPlayer=tracked|other containerInDoc=… sticky=1
  htmlClass=1 minimized=1 video=<id> id=<expanded id> paused=0|1 hit=<elementFromPoint>`. Logged
  immediately on landing (throttle reset).
- Harness: §33–35 added (forced CSS, inline visibility + home log on landing, preview player
  cannot hijack tracked player/video id). Fixture selector support for tag-only and `[attr]`
  queries; pure-tag matches fixed.

### 6.0 Changes in v0.5.2 (build 30) — stale route tracking & Home control fallback

Build 29 device logs: `no in-app home link found, staying on watch (enter)` (no navigation) then
`nav / → /watch?v=… (watch depth 1) active=1 expanding=0` → `card closed` one second later.
Cause: route changes were only checked while the card was active (the inactive 700 ms sweep
skipped `checkNavigation`), so the home→watch transition was first seen after entering and
mistaken for "opened another video"; also `yt-navigate-finish` didn't reach the document listener.

- **Route tracking always on:** the 700 ms sweep calls `checkNavigation()` on every tick
  (inactive too), and `yt-navigate-finish`/`yt-navigate-start` listeners are registered on
  **window and document**, so `lastWatchHref`, `watchDepth` and `browseMemo` are current before
  minimizing. `nav …` debug logs now also appear while browsing.
- **No false close:** in the watch branch, when active and not expanding, a transition for the
  same watch page the card was entered on (`state.returnTo` pending and `href ===
  state.watchHref`) re-applies the card (`schedule(applyCard, 60)`) instead of `exit()`.
- **History first, including home:** `returnToBrowse()` uses `history.back()` whenever
  `fromHistory` is true (build 29's log proves `watch depth 1` for home→watch); after 500 ms
  without leaving watch it falls back to the matching in-app link or the in-app Home link.
  Deep links (no history target) go straight to the in-app link.
- **Finds the real mobile Home control:** `clickInAppLink('/')` now also scans
  `ytm-pivot-bar-item-renderer`, `ytm-pivot-bar-renderer [role="tab"]`, `[title="Home"]`,
  `[aria-label="Home"]`, header/logo links and `[role="tab"]`, resolves a label/icon to its
  enclosing control (`a, [role=tab], button, ytm-pivot-bar-item-renderer`), and clicks with
  `el.click()` or a dispatched `MouseEvent`. When nothing matches it logs diagnostics:
  `no in-app home link: anchors=N homeAnchors=N pivot=yes|no pivotVisible=yes|no hrefs=…`.
  Successful clicks log `in-app link clicked: <tag.class[title]> → /`.
- Harness: §19/21/22 updated to `history.back` for home (one step back), §29–32 added (delayed
  home→watch discovery keeps card, window-only nav event tracked before minimize, pivot-bar Home
  element clicked for deep links, no-match diagnostics detail).

### 6.0 Changes in v0.5.1 (build 29) — fix hard reload on minimize

Build 28 device logs showed `returning to browse / scroll=0 via spa-nav (enter)` followed by
`Page loads finished: 1` → a new document load: the synthetic body-level anchor to `/` is **not**
handled by YouTube's router as an SPA link from a watch page, so WebKit hard-loaded home and the
player/card died. Also `watchDepth` was not 1 (extra URL changes on the watch page), so the home
path took `spa-nav` rather than history.

- **Home `/` now clicks YouTube's own in-app Home link** (`a[href="/"]`, preferring
  `ytm-pivot-bar-renderer` / `ytm-pivot-bar-item-renderer` / header logo, visible, inside
  `ytm-app`, excluding Onlyu controls) via `clickInAppLink('/')`. The element lives inside the
  app, so YouTube's router runs the same SPA path as a user tap — the body-level player
  survives and the card stays. This is the path confirmed alive in v0.9.4 by tapping the Home
  tab with the card up. Log: `returning to browse / scroll=<y> via in-app home link (<source>)`.
- **Other browse targets** (`/results?…`, channel): if the watch page was one step from them
  (`fromHistory`), `history.back()` (popstate → YouTube router), with a 500 ms fallback to the
  in-app Home link if the URL did not change. With no reliable history step: matching in-app
  link if one exists, else the in-app Home link, else **stay on watch** (never a body anchor).
- **No synthetic anchor for browse returns.** `navigateSpa()` remains only for `expand()`
  (`/watch` anchors are handled as SPA by YouTube's router).
- **Reload detection:** `sessionStorage['onlyu-mini-active']` is written when the card opens
  and cleared on landing/exit. If the script installs again while the marker is fresh (<60 s),
  it logs `page reloaded while miniplayer was active (card lost); <url> video=<id>` — visible in
  Diagnostics immediately.
- **Navigation diagnostics:** `checkNavigation` logs every URL transition at debug:
  `nav <prev> → <href> (watch depth N|browse) active=… expanding=…`.
- Harness: §19/20 updated (Home link clicked, no anchors, no history.back for home), §25–28
  added (non-home history.back, fallback to Home link, no-link stays on watch, reload marker).

### 6.0 Changes in v0.5.0 (build 28) — Stage 1: return to browse, wider card, smooth expand

- **Wider card:** `width: min(58vw, 300px)`, `max-width: 58vw` (landscape `min(34vw, 280px)`),
  still 16:9, bottom-right above the tab bar.
- **Minimize returns to the browse page.** While a non-watch page is showing, `miniplayer.js`
  remembers `browseMemo = { href, scrollY }` (updated on `yt-navigate-finish` and passive
  `scroll`) and counts consecutive watch pages since the last browse page (`watchDepth`). On
  `enter()` / the chevron, `returnToBrowse()` sends the user back behind the card:
  - `watchDepth === 1` (video opened from that browse page) → `history.back()`, which keeps the
    history stack clean; if the URL has not changed after 500 ms it falls back to an SPA anchor
    navigation to the remembered href.
  - Otherwise (deep link, watch chain, no memo) → SPA anchor navigation to the remembered
    browse href, or `/` (home) when there is none.
  The body-level `#player-container-id` survives the SPA navigation, so playback is untouched
  and the card class keeps the player pinned. Logs: `returning to browse <href> scroll=<y> via
  history.back|spa-nav`, then `returned to browse <href> (restoring scroll <y>)`.
- **Scroll restore.** When the browse page lands with the card up, `scheduleScrollRestore`
  calls `window.scrollTo(0, y)` up to five times over ~1.2 s (YouTube re-renders the feed after
  navigation); any touch/wheel cancels it immediately so it never fights the user.
- **Smooth expand.** Tapping the card from a browse page no longer exits before navigating.
  `expand()` sets `state.expanding`, keeps the card and playback going, and SPA-navigates to
  `/watch?v=<id>`; `checkNavigation()` calls `finishExpand()` on `yt-navigate-finish` for that
  video, dropping the card class so the same player simply expands into the watch layout (no
  re-buffer, no unpin flicker). A 1.8 s fallback closes the card if navigation never lands.
  Same-watch-page expand still exits in place.
- **Expanding the right video.** `applyCard()` refreshes `state.videoId` whenever the video in
  the card changes (auto-advance / next), and `expand()` prefers `currentVideoId()`.
- `state()` diagnostics add `returnTo`, `expanding`, `watchDepth`, `browse`, `restoredScroll`.
- Harness (`miniplayer.test.mjs` §18–24): wider CSS, home-opened minimize → `history.back` +
  scroll restore, deep-link minimize → `/`, expand keeps the card until landing, 1.8 s
  fallback, auto-advanced video is expanded, opening another video still closes the card.

### 6.0 Changes in v0.4.1 (build 27)

- **Chevron joins the top-controls portal.** `topLayer` finds `[data-onlyu-top-controls]` inside `#movie_player`, under `#player-container-id`, or inside `#player-control-overlay`. `ensureChevron` appends the chevron to the portal (not the `#movie_player` root) and nudges `window.__onlyuTopControls.place()`; fullscreen.js positions it top-left over the video.
- Unchanged: click + touchend activation (≤16 px, ≤800 ms, 350 ms de-dupe), round 40 px chevron, app-style card controls.

### 6.0 Changes in v0.4.0 (build 26)

- **Chevron joins the shared top-controls layer.** When `[data-onlyu-top-controls]` exists inside the player (fullscreen.js v0.2.5), `ensureChevron` appends the chevron to the layer and nudges `window.__onlyuTopControls.place()`; fullscreen.js positions it (40×40) alongside autoplay / CC / settings / PiP, all above the player overlays. Without the layer the chevron keeps the row/anchor placement from v0.3.0.
- **Activation fallback.** Besides `click`, a tap on the chevron activates on `touchend` (≤ 16 px movement, ≤ 800 ms) in case WebKit withholds the synthetic click after the press events were swallowed in capture phase. Click + touchend for one tap is de-duplicated (350 ms).
- Diagnostics: `chevron tapped (click|touchend)` then `chevron → miniplayer…`; the top-controls hit test from fullscreen.js includes the chevron (`chevron rect=… hit=self`).
- The chevron is a round 40 px button with a translucent dark background in both placements.

### 6.0 Changes in v0.3.0 (build 25)

- **Swipe removed completely.** Native `MiniplayerSwipeRecognizer.swift` / `MiniplayerGestureCoordinator` deleted; `window.__onlyuMini` no longer has `canStartAt`, `prepare`, `commit` or `cancel`. `enter()`, `exit()`, `expand()`, `isActive()`, `state()` remain. Nothing on the page listens for swipe gestures any more, so YouTube's own scrolling and double-tap seek are untouched.
- **Chevron is the entry point.** `[data-onlyu-miniplayer-chevron]` is injected at the top-left of the player (`z-index: 2147483100`, above YouTube overlays and the PiP button). It swallows `pointerdown`/`pointerup`/`touchstart`/`touchend`/`mousedown`/`mouseup`/`click` in capture phase (`stopPropagation`) so the tap is never read by YouTube's player as a video tap (which was showing the scrub bar and play/skip controls instead of minimising). Diagnostics logs `chevron tapped` then `chevron → miniplayer`.
- **`fullscreen.js` no longer touches it.** `layoutPipButton`/`shiftControlLeft` and `findCCButton` skip `isOnlyuControl()` (piP button, chevron, card controls). Build 24's bug: the PiP spacing pass moved the chevron 45 px left (off-screen), so it vanished after a flash and the tap hit the video. The `.onlyu-pip-overlay` fallback moved to top-right so it cannot cover the chevron.
- Card controls unchanged from v0.2.0: round pause/play (glyph follows video events), round close, tap the card to expand (used when YouTube renders no `ytp-miniplayer-ui`, which is the case on mobile web because it has no `setMinimized`).

### 6.0 Changes in v0.2.0

- **Swipe must start on the video.** `canStartAt(x, y)` returns `{ok:false, reason:'outside-video'}`
  for a point that is not over the playing video (±8 pt), so a downward swipe over the comments or
  description scrolls the page as before. The native pan passes **viewport** coordinates
  (scroll offset subtracted) and allows a natural diagonal (left-thumb) swipe: `prepare` at 16 pt,
  `commit` at 48 pt, horizontal drift up to max(24 pt, dy × 0.8). Earlier thresholds
  (70 pt / 14 pt / 90 pt) and starting anywhere on the watch page are gone.
- **Top-left chevron button.** A small translucent circular button with a white down chevron is
  inserted as the first control of the player's top row (`[data-onlyu-miniplayer-chevron]`), so
  YouTube's controls reflow; any overlapping control is shifted right with `translate` (an
  overlay at top-left is used only when no top-row control exists). Tapping it enters the card
  without a swipe (`chevron → miniplayer` log); it is hidden while the card is active and
  re-applied after SPA navigation / player re-renders. Shorts and non-watch pages never show it.
- **Card controls.** The mobile web player has no `setMinimized`, so YouTube renders no
  `ytp-miniplayer-ui` and the card carries its own controls, matching the YouTube app: a large
  round pause/play button at the card's top-left, a round close (X) at top-right, tap the rest
  of the card to expand. The pause/play glyph follows the video's `play`/`pause`/`ended` events.
  YouTube's own watch-page overlays (chrome, progress, gradients, title) are hidden inside the
  card while it is active. YouTube's real `ytp-miniplayer-ui` is preferred if a future build
  renders it.

### 6.1 Public API (`window.__onlyuMini`)

| Member | Purpose |
| --- | --- |
| `canStartAt(x, y)` | Read-only gate: watch page, a non-preview `#movie_player`, video playing (`getPlayerState()` 1/3 or `!paused`). Returns `{ ok, onVideo, playing, videoId, top, height, pageY }` or `{ ok: false, reason }` (`already-active`, `no-player`, `not-playing`, `player-hidden`) |
| `prepare(x, y)` | Calls `canStartAt`, records `window.scrollY`, sets `document.body.style.overflow = 'hidden'`. Returns `{ ok, scrollY, videoRectTop, videoRectHeight, videoId }` |
| `commit()` | Synchronous: restores the frozen offset, adds `onlyu-miniplayer` to `<html>`, calls `player.setMinimized(true)` (+ `setActiveMiniplayer(true)` when present), schedules a scroll re-assert and the fallback controls. Refuses if `prepare` is older than 8 s, the player is gone or paused. Posts `{ type: "miniplayer", state: "active" }` |
| `cancel()` | Unfreezes scrolling and restores the offset (a swipe that turned out not to be a miniplayer) |
| `enter(x, y)` | `prepare` + `commit` in one call (diagnostics, tests, shortcuts) |
| `exit({focus})` | Removes the card class and fallback controls, `setMinimized(false)`, unfreezes scrolling, posts `{ state: "closed" }` |
| `expand(source)` | Restores the watch layout in place when the page still shows the playing video; otherwise keeps the card up while SPA-navigating to `/watch?v=<currentVideoId>` and exits on `yt-navigate-finish` (1.8 s fallback closes the card) |
| `isActive()` / `state()` | Diagnostics |

### 6.2 Card layout (CSS, `!important` on every positioning property)

YouTube writes inline `position/top/height/transform` on `#player-container-id` as the page
scrolls, so the card rules must win:

```css
html.onlyu-miniplayer #player-container-id {
  position: fixed; right: max(12px, env(safe-area-inset-right));
  bottom: calc(64px + env(safe-area-inset-bottom)); top: auto; width: min(58vw, 300px);
  height: auto; transform: none; z-index: 2147482000; border-radius: 12px;
  overflow: hidden; box-shadow: 0 8px 28px rgba(0,0,0,.65); background: #000;
}
/* landscape: width min(34vw, 280px) */
html.onlyu-miniplayer #player-container-id #movie_player {
  width: 100%; height: auto; aspect-ratio: 16 / 9; position: relative;
}
```

The card sits just above YouTube's floating tab bar (`64px`, the same offset the queue pill
uses) and inside the safe areas. YouTube's own close / expand controls are forced visible so the
card is dismissible even when the player's controls are hidden.

### 6.3 Behaviour

- **Staying alive:** `yt-navigate-finish`, `yt-navigate-start`, `popstate`, a `MutationObserver`
  on the document, and a 700 ms sweep re-apply the card after YouTube re-renders. If YouTube
  leaves the minimized state on its own (its `onCloseMiniplayer` path), the card closes with it.
  If the player container disappears entirely, the card closes and logs it.
- **Minimize returns to browse (v0.5.1):** entering the card from a watch page navigates back
  to the browse page the video was opened from (home, search, channel, …), or `/` when there
  is none — home through YouTube's own in-app Home link, other pages through `history.back()`
  when one step back. The player container survives the SPA navigation and playback continues.
  Scroll is restored after the browse page renders; if no SPA-safe route exists the card stays
  on the watch page and a warning is logged.
- **Opening another video:** a SPA navigation to a watch page while the card is up closes the
  card and restores the normal watch layout (except the card's own expand navigation, which
  keeps the card until the watch page lands).
- **Close control:** `.ytp-miniplayer-close-button` / `.ytp-gated-actions-overlay-miniplayer-close-button`
  stops playback and closes the card (as in the YouTube app).
- **Expand control:** `.ytp-miniplayer-expand-watch-page-button` calls `expand()`.
- **Fallback controls:** only when YouTube renders no `ytp-miniplayer-ui` at all (renamed or
  removed in a future build), a small close/expand pair is injected into the player
  (`.onlyu-miniplayer-fallback`).
- **Shorts and other hosts:** ignored. Sub-frames only post their version marker; the module is
  injected top-frame-only.

### 6.4 Native counterpart (`MiniplayerGestureCoordinator`)

The swipe is decided in Swift (see ARCHITECTURE §7 "MiniplayerGestureCoordinator"); the page
never listens for touch events, so YouTube's own gestures (double-tap seek, scroll-to-fullscreen)
are untouched. The native side calls `canStartAt` on touch-down, `prepare` at 24 pt and `commit`
at 90 pt with ≤10 pt horizontal drift, and blocks Shorts and the bottom 80 pt.

### 6.5 Failure modes

- **Player does not shrink / black card:** `setMinimized` is not on this player build. Diagnostics
  logs `entered miniplayer (setMinimized unavailable)`; the card still pins the container, which
  is the degraded-but-usable outcome.
- **Card fights the page:** the `!important` rules are the contract; if YouTube adds its own
  `position: fixed` container, check `player-container-id` in Web Inspector.
- **SPA navigation swaps the container:** the observer + sweep re-apply the card; if the player is
  torn down the card closes (logged) rather than pinning a dead element.
- **Non-watch pages:** `canStartAt` refuses with `no-player`, so the gesture is a no-op there.

Harness: `node scripts/tests/miniplayer.test.mjs Onlyu/Scripts/miniplayer.js` (fake DOM): gate on
watch page / paused / Shorts / off-host, prepare→commit scroll freeze and offset restore, style
injection, minimize + restore calls, `active`/`closed` events, close control stopping playback,
the card following YouTube's own minimized state, and expand navigating back to the video.

---

## 7. Version tracking

Each module keeps `var VERSION = "x.y.z"` and posts `scriptInstalled`. Bump the version whenever behaviour changes, and record the matching app build in the diagnostics screen. When YouTube changes something, the diagnostics screen should make it obvious which module is stale (e.g. `adblock` installed but `pruned` counter not rising).


---

## 8. `watch-router.js` — injected at document end, top YouTube frame only ✅ confirmed on device (build 32)

Stage 2 router between the two web views. Reads `window.__onlyuRole` (injected at document
start by `WebViewConfigurationBuilder`, "browse" or "watch"; falls back to URL path if absent).

- **Browse role:** capture-phase `click` on any `a[href]` whose resolved URL is same-host
  `/watch` with a `v` id → `preventDefault` + `stopPropagation` + `stopImmediatePropagation`
  and post `{ type: "openWatch", videoId, href, title, thumbnailURL }`. `title` and
  `thumbnailURL` are optional metadata from the tapped card for the native loading cover;
  a missing/changed card layout sends nulls. v0.4.0 (build 91) also looks in the card around the
  link, never takes a duration badge for the title, and sends `hasProgress` when the card has the
  red bar of a partly watched video. Browse never navigates; log
  `browse tap → openWatch <id>`. Non-watch links pass through untouched.
- **Watch role:** walks the click target ancestors for a back control (any element whose
  `aria-label`/`title` is exactly Back / Go back / Navigate back, or a button/anchor/yt-button-
  shape/role=button whose class matches `back[-_](button|icon|arrow)`), and for a Home/logo
  control: the direct-loaded watch top bar's top-left `<ytm-home-logo> > button[aria-label="YouTube Home"]`
  (a button, not an anchor) or any `/` link with no `v` param. Back is swallowed and posts
  `{ type: "watchExit" }` (`watch back → watchExit`); the logo/home control is swallowed and
  posts `{ type: "tabSelect", tab: "home" }` (`watch home logo → tabSelect home` /
  `watch home link → tabSelect home`), which native routes through the same miniplayer +
  browse-tab switch as the bottom bar. `/watch` links inside the watch view are left to
  YouTube's SPA.
- Off-host and sub-frames post only `scriptInstalled` (`watch-router v0.4.0`).
- Harness: `node scripts/tests/watch-router.test.mjs Onlyu/Scripts/watch-router.js`.

---

## 8b. `tab-bar.js` — injected at document end, top YouTube frame only

Supports the native pinned bottom bar (`OnlyuTabBar.swift`) mirroring YouTube's Home / Shorts /
Subscriptions / You pivot bar on every page, including the watch view (which has no pivot bar of
its own on m.youtube.com). Version `0.1.2`.

- **Hides YouTube's pivot bar in both roles** with `<style id="onlyu-tabbar-style">`:
  `ytm-pivot-bar-renderer { opacity: 0 !important; pointer-events: none !important; }` and
  neutralises `[has-pivot-bar="true"] ytm-app { padding-bottom: 0 !important; }`. It must stay
  laid out (not `display: none`) because YouTube lazy-loads the signed-in avatar `<img>` in the
  You tab only when the bar has a layout box; with `display: none` the avatar URL is empty.
- **Browse role:**
  - Reads the selected tab from the real pivot bar (`ytm-pivot-bar-item-renderer [role="tab"]`
    with `aria-selected="true"`) and maps classes `pivot-w2w` Home, `pivot-shorts` Shorts,
    `pivot-subs` Subscriptions, `pivot-you` You (fallback: label text, then route pathname).
  - Reads the You avatar URL from `ytm-pivot-bar-item-renderer .pivot-you img`.
  - Posts `{ type: "tabState", active, avatarURL }` when either changes (1 s reconcile loop plus
    `yt-navigate-finish`/`yt-page-data-updated`/`popstate`/`hashchange` and a MutationObserver
    scoped to the pivot bar only).
  - Exposes `window.__onlyuTabs.select(key)` (`subs` alias accepted): finds the real
    `.pivot-<class>[role="tab"]` element and calls `.click()`, so YouTube's own handler does an
    SPA navigation with no reload. Logs `tab select <key> (was <old>)`; if the selection did not
    move after 700 ms it retries the click on the outer `ytm-pivot-bar-item-renderer`.
  - Shorts has no pivot bar (v0.1.2). There `select()` clicks a temporary link inside `ytm-app`, which
    YouTube's router follows without a page load, and loads the page if the address hasn't changed
    after 1.5 s. Without `ytm-app` it returns false and logs a warning.
- **Watch role:** hides any pivot bar, never posts `tabState`; `select()` returns false because
  the browse view owns navigation. The watch top-left logo is handled by `watch-router.js`.
- Off-host and sub-frames post only `scriptInstalled`. Harness:
  `node scripts/tests/tab-bar.test.mjs Onlyu/Scripts/tab-bar.js`.

---

## 8c. `watch-lifecycle.js` — injected at document end, top YouTube frame only

Retained watch-document lifecycle (v0.3.1). Passive on browse/off-host/sub-frames (marker only).
On the watch role it:

- Reports `{ type: "watchShell", state: "ready", reason, href }` when YouTube's router is usable
  (initial `yt-navigate-finish` / `yt-page-data-updated`, with a 900 ms settle fallback).
  Also reports `{ type: "watchShell", state: "router", reason, href }` on the first real
  `yt-navigate-finish` / `yt-page-data-updated` event, emitted even if the settle `ready`
  signal already fired earlier. Native prewarm readiness requires this `router` signal; direct
  watch hard-loads keep the `ready` attach/fallback behaviour. `state()` exposes both `spaReady`
  and `routerReady`.
  m.youtube.com fires `state-navigateend` on `window`; neither `yt-*` event was seen there on
  2026-12-26. It sends both signals, but only on a page that isn't `/watch` (the prewarmed home
  page). A directly loaded video keeps its settle timer and half-built-page check, and routes are
  still found by polling, because a late event can belong to the previous page.
  Reports route changes as `{ type: "watchRoute", videoId, href }`.
- Exposes `window.__onlyuWatch.navigate(id, token)` — same-document navigation via a synthetic
  `/watch?v=` anchor; replaying the current id seeks to 0 and calls `playVideo()`. If the URL has
  not changed after 2.6 s, it posts stage `fallback-hard` and assigns `location.href`.
  `attach(id, token)` arms readiness/autoplay for a route already hard-loaded by native without
  navigating again. `suspend()` pauses and refuses main-player playback while hidden; any
  `play` event on the main video is immediately paused while suspended. `navigate`/`attach`
  clear the suspended state.
- For a token-bearing request, polls at 110 ms across stale route/player-data reads (until a
  9 s timeout) and posts `watchStage`: `route`, `ui` (player + video + watch chrome, or after
  1.2 s if the page's app part is up), `playing` (main video actually playing), `frame` (first
  `requestVideoFrameCallback`, or an 80 ms fallback), `failed` on timeout. Autoplay makes at
  most 8 `playVideo()` nudges inside a 4.5 s window and stops once playback starts or the video
  has advanced past 0.5 s; a later user pause is never overridden.
- **Half-built page.** YouTube starts the player from one script and the rest of the page from
  a separate app script, and the second can stall. The app counts as up once YouTube's router has
  fired, the watch chrome is in the DOM, or `#player-control-container` has a child. A full load
  (`attach` only) still without it after 3 s posts stage `boot-stalled` once and logs
  `boot stalled: readyState=… routerReady=… ytm-app=<children> appScript=…` (no URLs). Native
  then reloads once behind the cover (ARCHITECTURE.md, watch open coordinator).
- With `window.__onlyuWatchPerf` (`ONLYU_WATCH_PERF=1` at launch), logs
  `watch-lifecycle perf <event> …` timestamps to Diagnostics, including `perf router-ready`.
- Harness: `node scripts/tests/watch-lifecycle.test.mjs Onlyu/Scripts/watch-lifecycle.js`.

---

## 8d. `top-bar.js` — injected at document end, top YouTube frame only

Tells native when to blur the area behind the status bar (docs/ARCHITECTURE.md §3). Browse role on
YouTube hosts only; elsewhere it posts just `scriptInstalled`. Version `0.1.0`.

- YouTube slides `#header-bar` away on scroll by adding the class `out`, and names the page kind in
  `data-mode` on the element inside it. A MutationObserver on the header follows both.
- Posts `{ type: "topBar", visible, mode }` on a change only. With no header it reports visible, so the
  solid color stays.
- YouTube can replace the header, so it is looked up again every second and on `yt-navigate-finish`.
- Harness: `node scripts/tests/top-bar.test.mjs Onlyu/Scripts/top-bar.js`.

---

## 9. `native-video.js` — Phase 0 spike (DORMANT after no-go), injected only with `ONLYU_NATIVE_VIDEO_SPIKE=1`

**Status: dormant.** Phase 0 concluded no-go on 2026-12-21 (SABR-only adaptive formats; direct itag 18 URL 403 even from page JS; alt clients rejected). `NativeVideoSpikeFeature` keeps `native-video.js` out of `ScriptLoader.modules` and hides the diagnostics section unless the app launches with `ONLYU_NATIVE_VIDEO_SPIKE=1`. The spec below is retained for reference.

Page-side half of the hybrid native AVPlayer video spike (Approach A). Guarded on
`window.__onlyuNativeVideo`; version `0.1.0-spike`; posts `scriptInstalled` in every frame but is
passive outside the top watch frame (non-watch roles get an inert API).

- **`context()`** — reads `INNERTUBE_API_KEY`, `INNERTUBE_CONTEXT` (full `pageContext` plus
  `client.visitorData`, `hl`, `gl`, `clientVersion`), `navigator.userAgent`, `LOGGED_IN`,
  `SESSION_INDEX`, current `/watch` (or `/shorts`) video id, the `<video>` rect, and the page's
  captured player-response summary `pageFormats` (from `native-audio.js`'s `window.__onlyuPageFormats`).
  Native requests it as `JSON.stringify(...)` before running the spike.
- **`enterOverlay()`** — adds `html.onlyu-native-video`, injects a `<style>` that makes `html`,
  `body`, `#app`, `#movie_player`, `.html5-video-player`, `.html5-video-container`, `.video-stream`
  transparent and sets the web `<video>` opacity to 0 (layout and touch surface preserved); saves
  `{ time, paused, muted }`, pauses + mutes the web video; sets `window.__onlyuNativeVideoActive`
  (the `native-audio.js` handoff stands down); starts `ResizeObserver` + 500 ms rect reporting;
  posts `{ type: "nativeVideo", action: "rect", found, videoId, x, y, width, height,
  viewportWidth, viewportHeight, dpr }`.
- **`exitOverlay(restoreWeb)`** — removes the class and flag, stops rect reporting, restores the
  web video's mute state; with `restoreWeb` true also restores the saved time and resumes only if
  it was playing (fallback path). Without it, leaves the web video paused but unmuted for the caller.
- **`currentRect()` / `reportRect()` / `active()` / `isVideoHidden()`** — diagnostics helpers.
- **Failure modes:** every hook is fail-soft; missing `<video>` produces `found:false`; if the
  script throws on enter, native logs and falls back; stopping the spike always restores the page.

Harness: `node scripts/tests/native-video.test.mjs Onlyu/Scripts/native-video.js` covers context,
overlay enter (CSS/flag/pause/mute/rect), idempotent re-enter, exit with/without restore, and
saved pause/mute/time restoration.

### Temporary inactivity and opening a video from the miniplayer

`background.js` snapshots intent with `prepareDeparture()` on resign-active. It starts the background cycle and handoff on actual background entry. On a transient return it can recover the same interrupted video while respecting explicit pauses. iOS may still interrupt WebKit during system gestures.

When Home opens a different video while the watch view is minimized, native resets the card and navigates in one JavaScript evaluation. `__onlyuMini.exit({silent:true, action:'navigate'})` removes the card class and controls, restores the inline styles saved by the card, and suppresses the close bridge message. A failed reset uses the existing document-load fallback. Reopening the same video still expands in place.

## Watch audio gate and settings playback

**Play/pause intent (`background.js` v0.6.0).** A pause counts as the user's only when it follows a press on a recognised play/pause control within 1.2 s, or a completed tap anywhere within 350 ms (swipes never count). Control labels are matched whole, so "Autoplay is on", "Playlist" and "Playback speed" are not the play control. `remotePlay()` marks the video as wanted for the rest of the background cycle and restarts the 8 s stall watch. After `enterForeground()` from a playing cycle, one non-user pause within 700 ms is undone. `interruptionBegan()` is called by native at `AVAudioSession` `.began`; a PiP pause that belongs to the interruption does not latch pause intent. Harness: `background-intent.test.mjs`.

**Headphones (`background.js` v0.6.1).** `routeLost(away)` pauses when an external output disconnects. While the app is away it records a user pause, so recovery cannot restart it on the speaker. On screen it only pauses, because play in the fullscreen controls is not a tap the page can see.

`watch-audio-gate.js` runs at document start in the watch view. It holds video audio muted while the native loading cover is present and restores the intended mute state after the cover is removed. Navigation tokens reject stale releases, and dismissing the watch page keeps it silent. The native reveal cap still releases the cover if readiness signals are missing. A release that arrives before the watch route changes (6 s cap) is remembered and applied when the route arrives; a newer `begin()` cancels it. When a document finishes loading after the cover is gone, `BrowserController` opens its gate from the `watchShell` message.

`fullscreen.js` (v0.3.2) remembers whether the current video was playing when the settings cog was pressed (including the untagged `button.player-settings-icon`, label `Playback Settings`). A bounded recovery (3 attempts) resumes a pause while the sheet is open; the dimmed area (`bottom-sheet-container`) counts as part of the sheet. Pages are compared without the hash, because YouTube adds `#bottom-sheet`. It stays out after an explicit pause control, a navigation, native fullscreen, while the app is leaving or a handoff is active, and after `cancelSettingsRecovery()`, which `routeLost`, `interruptionBegan` (`background.js` v0.9.2) and the watch view's `suspend()` call. Logs: `settings pause -> resuming`, `settings pause -> skipped (<reason>)`, `settings pause: play() failed`. `background.js` excludes settings interactions from pause-intent attribution. The recovery resumes rather than prevents the pause, so a very short gap may be heard.

Run `bash scripts/test-scripts.sh` for the JavaScript harnesses. Check watch loading, settings and remote pause on a physical iPhone because WebKit and system media controls require device verification.

**Continuous queue playback (Stage 2B).**

- `background.js` v0.6.2: when a video ends off screen and another plays, the 3 s system-pause window and the 8 s stall watch restart for the new video. Lock-screen pauses are still respected.
- `native-audio.js` v0.2.7-spike: when native audio reaches the end, `handoffReturn({ finish: true })` plays the web video's last 0.3 s, so the page's own `ended` drives the queue or YouTube autoplay. If it hasn't ended after 2.5 s, the script reports `ended` itself.
- `watch-lifecycle.js` v0.2.0 and `watch-audio-gate.js`: `navigate`/`attach` take `audible`, which opens the gate at once for a video that starts without a loading cover.
- `miniplayer.js` v0.7.6: closes with action `lost` when YouTube removes the player container, so native can restore the card during a queue advance.

---

## 10. `page-idle.js` — injected at document start, top frame only

v0.1.0 (build 60). `window.__onlyuPage.every(fn, ms)` registers a repeating timer. `setIdle(true)` clears them all; `setIdle(false)` runs each once at once and restarts it. A timer registered while idle waits for waking. Native decides when (ARCHITECTURE.md §10), and each change logs `page-idle: idle (N timers)` or `awake (N timers)`.

Registered: `native-audio.js` sync tick (250 ms), `miniplayer.js` sweep (700 ms), `queue-bridge.js` sweep (1 s), `fullscreen.js` sweep and arm (2 s), `tab-bar.js` reconcile (500 ms). Each falls back to `setInterval` when the helper is missing, as in subframes.

**Away from the app** (`__onlyuBg.isLeaving()`): `fullscreen.js` v0.3.7 skips PiP-button and top-row placement and `miniplayer.js` v0.7.9 skips chevron work. `background.js` v0.9.8 runs both once at the end of `enterForeground`. PiP permission, fullscreen reconciliation, the card, queue tracking and audio sync keep running.

---

## 11. `native-player.js` — injected at document end, top frame only; acts on the watch web view

v0.2.0 (build 66; button since build 65). Adds the "native player" button to the portal row (`fullscreen.js` v0.3.8 places
it after the chevron). Not shown on Shorts, live videos or in the miniplayer. A tap posts
`{type:"nativePlayer", action:"request", videoId, title, channel, time, rate, hl, gl, x, y, width,
height, viewportWidth}`; the rect is in document coordinates. While active it posts `action:"rect"`
when the player moves or changes size (checked every 500 ms and on resize).

`window.__onlyuNativePlayer`: `setState("idle"|"loading"|"active")`, `handover(videoId)` (returns
JSON `{ok, time, playing, rate}` and pauses with `__onlyuBg.remotePause()`),
`restore(videoId, time, playing, rate)`. `details(videoId)` returns JSON `{videoId, chapters:[{title,start}], storyboard:{width,height,columns,
rows,count,interval,url}, upNext:{id,title}, likeState}` from `getWatchNextResponse()` /
`getPlayerResponse()` (or the page's first `ytInitialData` / `ytInitialPlayerResponse`), or null when
the page is not on that video. `url` holds `$M` for the sheet number. Data about another video is
ignored. See ARCHITECTURE.md, "Native player".

v0.3.0 adds, for full screen's action row (each only for the open video): `details().counts` (the
like and comment counts as the page's buttons show them), `rate(id, 'like'|'dislike')` (presses the
page's button and returns the state before it), `currentLike(id)` and
`openPanel(id, 'comments'|'save'|'more')`. These depend on `like-button-view-model`,
`dislike-button-view-model`, `yt-video-metadata-carousel-view-model` and the action bar's
`yt-overflow-menu-button-view-model`.

v0.4.0, for starting by itself: `snapshot(id)` returns the button's message plus `live` and
`started`, or null until the page and its player are on that video. While active, a `play` on the
main video is paused again (a video the page loads by itself must not play underneath).
`restore()` also unmutes, since a video that started behind the loading cover looks muted to
YouTube's player.

v0.5.0, for auto-generated captions: `details().autoCaption` (`{language, name}` when the video has
an `asr` track) and `autoCaptions(id)`, which returns `[[start, end, text]]` in seconds, or null
while loading (call again). The script wraps `XMLHttpRequest.open` and keeps the lines from the
player's own `/api/timedtext` answers (`kind=asr`, not translated) for the last three videos. The
address is never logged. This depends on `movie_player`'s `loadModule('captions')` and
`getOption`/`setOption('captions', 'track')`, which YouTube doesn't document.

v0.5.1 (build 70): `fullscreen()`, asked by `fullscreen.js` (§3.13). While active it posts
`action:"fullscreen"` (at most one per 600 ms) and returns true, and native opens its own full screen.
Otherwise it returns false and the web player behaves as before.

v0.6.0 (build 71): `setState("held")`. The web video is paused at once and on every later `play`, as
while active, but no position is reported and the button and `fullscreen()` do nothing. Native uses it
while loading without a cover, and after a failure until the user answers the alert. `snapshot()` counts
a held video with data as started. `restore()` returns to `idle`; a negative time or rate leaves the
page's own. A page reload loses the state, so native sends it (or `active`) again when the page
reports `playing`; `active` therefore pauses the web video too.

v0.7.0 (build 77), for YouTube's history: `report(videoId, {id, state, final, elapsed, stretches:[[start,
end, rate]]})`. Native measures the stretches (`Features/WatchHistory.swift`); the page sends them to the
addresses in its own player response (`playbackTracking.videostatsPlaybackUrl` once, then
`videostatsWatchtimeUrl`), on its own host, with its own cookies and account headers. Returns false when
the page has nothing about the video yet, and native asks again. The latest 3 videos' addresses are kept,
so a last report works after the page moved on. A failed report joins the next; the last is tried once more.
Only `https` addresses on youtube.com under `/api/stats/` are used. Addresses and playback IDs are never logged.

- If the web player already announced the video behind the loading cover, native reuses its playback ID
  (`cpn`), so it stays one viewing.
- On leaving a video the paused web player sends a last report with the position where native took over
  (seen in the simulator: `cmt=0.712 final=1`). `XMLHttpRequest.open` puts native's position in it, until
  `restore()` gives the video back to the web player.

v0.8.0 (build 89): `isActive()`, and `followRect(on)`: native turns the place report off in full screen and the card and on again
inline, which reports at once. Leaving `active` resets it.

v0.9.0 (build 91): `snapshot()` adds `startAt`, where YouTube's player data says it resumes (null: not said),
and counts a video paused under native (`active`) with data as started, like a held one.

v0.10.0 (build 96): state `page`, for Onlyu's controls over the page's picture (ARCHITECTURE.md).

- Classes on `<html>`: `onlyu-page-picture` hides YouTube's control layer (`#player-control-container`), Onlyu's old top row and the
  card's buttons; `onlyu-page-needs` shows them again; `onlyu-page-fullscreen` makes the player fill the view (`fillScreen(on)`).
- Posts `action:"page"` on media events and about once a second while playing: `playing, waiting, ended, time, duration, buffered, rate,
  live, needs, picture, pip, next`. `next` is the video YouTube's own countdown would have opened.
- `needs`: an ad, a warning, a sign-in, an error, or the page's own "Video unavailable" (`.player-error-overlay`, believed after
  700 ms, because after a navigation inside the page the player can still hold the previous video).
- `control(id, name, value)`: `play`, `pause`, `seek`, `speed`, `loop`, `quality`, `caption`, `pip`. `menu(id)`: JSON with the qualities
  and captions on offer. `keepPage()` tells a reloaded page again. `restore()` has a fifth argument, `underControls`.
- At the end it presses Cancel on YouTube's end screen, or the page would open another video after about 10 s.
- While the page fills the screen it keeps `sticky-player` on `#player-container-id`. YouTube takes it off then, and
  `queue-bridge.js`, `miniplayer.js` and `watch-lifecycle.js` know the watch page's player by it.
- `snapshot()` adds `unplayable`.

## 13. `media-tap.js` — injected at document start, top frame, watch role, iOS 26.2 or later

v0.5.0, for 1440p and 2160p in the native player (ARCHITECTURE.md); since v0.4.0 it can also ask for 1080p and below (TESTING.md §65). It only watches until native asks for copies.

- Wraps `addSourceBuffer`, `appendBuffer` and `changeType` on `MediaSource`, `ManagedMediaSource` and their
  buffers. The page's call runs first with its own arguments; an error in the tap never reaches the page.
- iPhones expose only `ManagedMediaSource` and `ManagedSourceBuffer`; the methods sit on classes without a global
  name, so the hooks go wherever the prototype chain has them.
- Counts what is appended (codec, bytes, kind of data). Between `start()` and
  `stop()` it also posts copies, base64 in 512 KB pieces, to the `onlyuTap` handler. At most 64 MB wait; more is
  dropped and counted.
- After a loss, the rest of that cluster or MP4 fragment is skipped.
- The page never appends the WebM seek index, so it is read from the page's own downloads as they pass
  `ReadableStreamDefaultReader.read()`: `{index: <file size>, times: [ms]}`. The file size tells the formats apart.
  v0.5.0 (build 94) also reads an MP4's `sidx`, which follows `ftyp` and `moov`; its `index` is a hash of those two, above any file size.
- `best(id, max)` gives the best height up to `max` the page has for that video, or null until it shows it.
- `offers(id)` says which of 2160 and 1440 the page has for that video, or null while it shows another.
- `load(id, t, height)` mutes the page's video and loads it again at `t` in that height, so everything is appended anew. `feed(t, stuck)`
  moves the paused video to just before `t` when it isn't loading that part. `endFeed()` undoes both.
- Encrypted video (`encrypted` event) is never copied. No addresses are read or logged.
