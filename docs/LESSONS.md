# What has been achieved and learned

A summary as of 2026-12-26 (build 79; the table does not list every build after 48). Task detail is in [PLAN.md](PLAN.md), manual checks in [TESTING.md](TESTING.md), script specs in [USERSCRIPTS.md](USERSCRIPTS.md). Update this file when a stage lands or something surprising turns up.

## Achieved

| Area | State |
| --- | --- |
| Shell, sign-in, ad blocking, background audio, fullscreen and PiP | Built (Phases 1–4) |
| Queue inside YouTube's own menus, auto-advance, saved across launches | Built (Phase 5) |
| Miniplayer over a second web view, native tab bar | Confirmed on the phone |
| Native audio handoff and lock-screen Now Playing | Confirmed on the phone |
| Stage 1: play/pause intent | Confirmed by the user |
| Stage 2A: audio ownership, headphone loss, handoff | Confirmed on the phone |
| Stage 2B: queue rules in `QueueCoordinator` | Confirmed by the user |
| Stage 3: lock-screen previous/next, artwork, replay | Confirmed by the user |
| Stage 4: PiP from fullscreen, tab changes during loading | Confirmed by the user |
| Full top row of player buttons on the first tap (build 45) | Confirmed by the user |
| Picture no longer stuck under running audio after returning from another app (build 46) | Confirmed by the user; cause not checked against a log |
| Opening the player's settings menu no longer leaves the video paused (build 48) | Confirmed by the user; no log reviewed |
| YouTube's fullscreen panel no longer drawn over the inline watch page (build 56) | Confirmed by the user; no log reviewed |
| 1440p and 2160p in the native quality menu, with hidden switches on lock and unlock (build 83) | User reported everything looks good; no log reviewed |
| Playback carries through lock and unlock, inline and miniplayer (builds 57–58) | User reported it seemed to work; no log reviewed |
| Pull-down on the title opens the native player's full screen (build 70) | Confirmed by the user; no log reviewed |
| Native failure asks instead of switching to the web player (build 71) | User reported it works great; forced failures seen in the simulator only |
| Thumbnail previews no longer play or contact YouTube (build 72) | User reported it looks great; no log reviewed; requests checked in a desktop browser only |
| Native requests are logged with network and address details, to explain bot blocks (build 73) | User reported it looks great for now; no log reviewed; no block explained yet |
| Native videos are reported to YouTube's history (build 77) | User reported it worked great; no log reviewed |
| The feed blurs behind the status bar, with no seam above the header (build 78) | User reported it worked great; no log reviewed |
| The app's tabs work from Shorts (build 79) | User reported it worked great; no log reviewed |

Still to build: Phase 6 (hardening, diagnostics, polish). A native video player from direct file URLs was dropped; an HLS one is being checked (below). The sleep timer and Shorts hiding were removed from the plan.

- **Optional native player (build 65, 2026-12-25):** a button on the watch page switches that video to Apple's player at the same position. On the phone, the player, background play and lock screen background play were reported working. Queue advance, PiP, AirPlay, calls, headphones, cellular and later days are not recorded (TESTING.md §39).
- **Own controls (build 66):** moving a hosting controller between parents needs its view removed from the old hierarchy first; without that, entering full screen crashed (seen in the simulator).

## Lessons: iOS and WebKit

- **A playing clock doesn't mean a moving picture.** After a return, audio can run while the picture is frozen; `paused` and `currentTime` both look healthy. Check that new frames keep coming (`requestVideoFrameCallback`): one frame can be drawn by a seek on a picture that then stays frozen.
- **Switching players is itself a gap.** The native audio handoff worked around WebKit's background pause. Once that pause is skipped (`BackgroundPauseGuard`), yielding to a second player on lock and back on unlock is the only break left, so the web video keeps playing.
- **The page can't tell who paused.** Fullscreen and PiP controls send no DOM click, and the system pauses with the same event. A pause counts as the user's from a recognised control or tap, or in PiP or fullscreen by assumption. The assumed ones are logged (`pause taken as the user's`). The assumption does not hold while the app is being left: a screen lock can pause a video that reports PiP, so a PiP pause with no tap just then is the system's.
- **A guess must be reversible.** Fullscreen's Play sends no tap either, so a recorded guess made the script pause every Play, and playback stayed blocked after leaving fullscreen. A guessed pause now gives way to the next `play`; only a pause known to be the user's is enforced, and in fullscreen even that one gives way to a `play` the script didn't start (Play there sends no tap).
- **Test stubs must fire media events.** The harness's `play()` didn't fire `play`/`playing`, which hid that bug.
- **Only native knows the app is leaving.** WebKit fires `blur` and `visibilitychange` in the foreground too. Only `willResignActive` starts a background cycle and only `didBecomeActive` ends it.
- **PiP from fullscreen is ambiguous at first.** The system PiP button and iOS moving the video into PiP on the way out look the same. Wait 300 ms, then keep it if the app is still active, or close it if it is leaving.
- **Entering PiP ends fullscreen quietly.** `fullscreen.js` swallows `webkitendfullscreen`, so other scripts must read the video's current mode rather than remember that fullscreen began.
- **Keep PiP disabled except when wanted** (in-player button or fullscreen), or iOS enters it on swipe-up from places we don't want.
- **Order matters when changing video off screen.** Native must tell the page to expect a new video before navigating, so send it directly, not from an async task. Hold a background task until the next video is playing, or iOS may suspend the app in the silence.
- **WebKit itself pauses video on background entry.** `WKContentView _applicationDidEnterBackground` interrupts media with video (seen in WebKit's source), so resuming afterwards always leaves a gap. Build 55 skips that call while an inline video plays; the user confirmed on the phone that it worked (no Diagnostics log reviewed).
- **A native video player needs its own lock handling** (in the HLS test, not yet checked on the phone). iOS pauses an `AVPlayer` whose layer is attached when the app leaves, so detach the layer and reattach on return. `didBecomeActive` must not deactivate the audio session the player owns, and the web fallback must not take the lock screen for the paused web video.
- **One owner for the lock screen.** Two classes installing remote commands conflicted; `NowPlayingCenter` is now the only one. In PiP, and with Control Center pulled over the open app, the controls are still WebKit's.
- **The page can't draw behind the status bar.** With `obscuredContentInsets`, content scrolls under it but WebKit clips fixed elements to below the inset, so a blur in page CSS never shows there. Native draws it, and the page only reports whether the header is showing (build 78).
- **Two system layers paint a solid band there:** UIKit's `scrollView.topEdgeEffect`, which has a public switch, and WebKit's color extension view, which needs the private `_setShouldSuppressTopColorExtensionView:`. Hiding only one leaves the band. If Apple removes the private one, the band returns and nothing else should break (build 78).
- **Hardware VP9 works.** iOS 26.2+ decodes it in WebKit's GPU process even though the app-process check says otherwise. Hiding VP9 capped quality at 1080p; only AV1 is hidden.

- **Two players hide a change of stream.** `replaceCurrentItem` is silent until the new stream has loaded (0.42 s on the phone). A second player started in step at volume 0, then a 100 ms crossfade, had no gap on the Mac: offsets 0 to 7 ms (build 83).
- **A launch argument beats a saved setting.** `-onlyu.native.quality 2160` also hides later writes to it, so a pick in the menu seemed to do nothing.
- **Register the VP9 decoder before making a player.** On iOS an `AVPlayer` made earlier never takes VP9, even in a new item (`-11848`). A Mac has no such limit, so only the phone showed it (build 82).
- **AVPlayer plays VP9 and Opus only as fMP4 HLS,** not WebM, and `CODECS` must say `Opus`: `opus` also gives `-11848`.
- **AVPlayer follows the playlist's times,** not those in the segments, so they have to be exact.
- **AVPlayer gives up on a local server that is silent for 2 to 6 s.** Begin a late segment with empty `free` boxes.

## Lessons: YouTube

- The controls overlay is created on the first tap, not at load.
- A single-page navigation can start playing without firing `yt-navigate-finish`, so readiness also has to be polled.
- The up-next video comes from `player.getWatchNextResponse()`, which can still describe the previous video just after a change.
- Direct video file URLs for a native player are not available: adaptive formats are SABR-only, the one direct URL returned 403, and other client identities were refused. Details in PLAN.md, "Phase 0 results". That attempt never tried HLS, which worked from a Mac on 2026-12-25; on the iPhone it was refused once with the bot check (build 63) and then played (build 64, a different video), with dependability checks pending (PLAN.md, "HLS re-check").
- Don't send background requests that pose as other YouTube apps with the login cookies. The audio feature did so on every video without a direct link; all failed, and they may have led to the bot check that refused the HLS test (build 63, not proven).
- One short successful run shows something can work, not that it is dependable. The build 64 HLS test was one video, about 2 s, on Wi-Fi.
- Before calling something impossible, list what was not tried (here: the HLS manifest, and requests without cookies).

- **YouTube keeps its own fullscreen state,** apart from the video element's. While `#movie_player.isFullscreen()` is true it draws `player-fullscreen-controls` (like / share row, related strip), which lands on the title and comments when the video is really inline, and the button reads "Exit full screen". `setFauxFullscreen(false)` resets it. Clear `document.fullscreenElement` first, or YouTube can pause the video. Hiding the panel with CSS alone leaves the button wrong.
- **Don't count on the end-fullscreen event.** YouTube leaves fullscreen only on `webkitendfullscreen`, which Onlyu swallows on a PiP switch and WebKit does not always send. Correct the state from the video's actual mode, and don't send a fake event: `background.js` and YouTube's resume logic listen to it.
- **Menus change the URL.** YouTube adds `#bottom-sheet` a few ms after the settings cog is clicked. Compare pages by origin, path and query, never `location.href`. The settings recovery cancelled itself this way, and its harness passed because it never changed the URL.

- Seeking only the `<video>` element after a pause can be undone: YouTube's player put it back when play resumed. Tell `movie_player.seekTo` as well (build 65, seen in the simulator).
- HLS from one cookie-free request works where direct file links did not. Ask once per opened video and never retry unasked; since build 71 a failure asks the user rather than falling back.
- **A native view over the video doesn't cover the page's gestures.** The pull-down on the title still reached YouTube, which asked for full screen on the paused web video underneath. Redirect the page's request rather than adding a second swipe gesture (build 70).

- **A page paused under the native player can start again.** A reload loses the script's state and the page autoplays. Native sends the state again on `playing`, and `active` pauses too (build 71).
- **YouTube drops `sticky-player` in a card-sized viewport,** so the miniplayer couldn't find the main player after a native failure. On `/watch`, fall back to the player in `#player-container-id` (build 71).
- **The mobile feed preview reuses `#movie_player`** (inside `ytm-video-preview`), so an id whitelist is not enough to tell it from the real player (build 72).
- **Refusing `play()` doesn't stop the traffic.** A preview still requests stream, stats and captions. Removing `inlinePlaybackEndpoint` and `inlinePlayerData` from the feed data does, seen in a desktop browser at phone size (build 72).
- **The paused web player still reports.** On leaving a video it sends a last watch report with its own early position, which would undo the progress native reported (build 77).

- **Shorts has no pivot bar,** so there is no tab to click. A temporary link inside `ytm-app` is followed by YouTube's router without a page load (build 79, seen in the simulator).

- **Buffering isn't always bandwidth.** YouTube's HLS server answers most segments in 0.1 s and now and then one in 1 to 20 s (RESEARCH.md §9).
- **Judge a shrinking buffer by its low points.** Segments come about 5 s at a time, so a steady supply also goes up and down.
- **Native's stream has nothing above 1080p.** 1440p and 2160p come only as VP9 or AV1, which the page gets in its own session.

## Lessons: tools and testing

- **Force failures to test them.** `ONLYU_NATIVE_FAIL=start|play|next` (Debug builds) showed bugs the harnesses missed (TESTING.md §45).
- **`simctl spawn … defaults write` misses the app's container.** Change settings in the app instead.

- **Compile a device-only test in; don't rely on a launch variable.** A variable lasts for that one launch, so the test vanishes when the app is opened from the home screen. `ONLYU_NATIVE_VIDEO_SPIKE=1 scripts/run-device.sh` now sets a compile condition.
- **A Mac result doesn't prove the phone's.** The same request returned a stream on the Mac (Python and Swift) while the iPhone got the bot check.
- **Keep the refusal reason readable.** Test H's status line is overwritten with `idle (stopped: hls-refused)`; the reason is in Recent logs, on the `hls response` line. Logs live in memory, so copy before closing or reinstalling.
- **`iPhone … is not listed by devicectl`** can appear although the phone is paired. Running `run-device.sh` again has worked (cause unknown).
- **Ask the phone directly.** `devicectl device process launch --console --terminate-existing -e '{…}'` runs a Debug build and prints its output on the Mac, so variants can be tried in one go (build 82).
- **Install without launching:** `ONLYU_LAUNCH=0 scripts/run-device.sh`, then open from the home screen. A `devicectl` launch can leave a Debug build waiting for a debugger, looking frozen.
- **Scripts and queue rules are tested on the Mac** (`scripts/test-scripts.sh`). Most Swift and everything iOS decides (audio session, PiP timing, lock screen) can only be checked on the phone.
- **Harnesses assert script versions**, so a version bump needs the matching test edit.
- **Harness stubs must match the real lookups.** For example `queue-bridge.js` finds the player with `querySelectorAll`, not `getElementById`.
- **The desktop browser with mobile emulation** is enough to check what `m.youtube.com` exposes, but not how iOS behaves.
- **Set the mobile viewport, then load the page again.** A first load at desktop size moves to the desktop site.
- **A stuck YouTube state can be forced to reproduce a layout bug:** `movie_player.setFauxFullscreen(true)`, then tap the video so the controls are created.

- `URLSession.data(for:delegate:)` does hand `URLSessionTaskMetrics` to the per-task delegate, so the protocol, address and proxy of a request can be logged (seen in the simulator, build 73).
- When the phone can't be reached, `run-device.sh` fails with "Unable to find a destination" and `devicectl` shows the phone as `unavailable`. Putting it on Wi-Fi fixed that (2026-12-25).

## How stages have gone well

Plan a stage, add logging where the cause is unknown, build with harness cases, install, and have the user check on the phone before the next stage. Bump the script version and build number so diagnostics show what is running.

## Refactoring without changing behavior

- Build the old and new code as two throwaway copies that print `DiagnosticsStore.appendLog`, and compare their logs. The Diagnostics sheet can't be opened in the simulator, and this also shows which faults were there before.
- Rules without UIKit or WebKit go in files of their own, so `scripts/tests/browser` and `scripts/tests/queue` can run the real code on the Mac.

## Skipping repeated work

- A "nothing changed" flag must only be cleared by the pass that would have noticed the change. The top row rescans at most every 2 s, so a quicker pass leaves the flag set.

## SwiftUI menus

- iOS wraps text early to avoid a one-word last line. An explicit line break is needed to match another app's wrapping.
- A menu row can be pressed while the card is still sliding in, so a scripted tap may land on another row. Wait for the slide first.

## Known limits and open checks

- A native stream address can answer "not found" for one video while others play (`XDssAeL3gp0`, twice as the next video, 2026-12-27, simulator). The web player took over; the cause isn't known.
- The hidden watch page's prewarm always timed out after 10 s because m.youtube.com fires `state-navigateend`, not the `yt-navigate-finish` / `yt-page-data-updated` the script waited for. Fixed in build 84 (`watch-lifecycle.js` 0.3.1) and seen working in the iOS 27.3 simulator (2026-12-26); not checked on the phone. Other scripts still listen for the `yt-*` events; whether anything depends on them is not checked.
- Native 1440p and 2160p (build 83) have no captions of the stream's own and no AirPlay video; those play in up to 1080p. The user reported build 83 as good on the phone, but no result is recorded for 10 minutes of 4K60, heat, far seeks or HDR.
- Videos whose page offers no direct audio link have no native audio handoff (build 64): a short gap is possible when locking from fullscreen or PiP.
- HLS native playback is not yet shown to be dependable (PLAN.md, "HLS re-check").
- With a three-dot menu open, YouTube's dimming stops below the status bar, leaving a faint edge there (build 78).
- The status bar blur needs iOS 26; earlier versions only get the matching color.
- Native watch history (build 77) waits while the page sleeps behind a locked screen, and is lost if the app is closed before it wakes. It relies on undocumented YouTube addresses.
- Fullscreen and PiP are outside the pause guard: locking there still switches players or resumes after a pause, so a short dip is possible.
- Whether iOS pauses PiP on lock, and whether a PiP window was visible when WebKit reported PiP, are not proven (build 57). The `PiP pause` lines log `mode=`, `pipElement=` and `pipWanted=`.
- Taking the exclusive audio session on lock could still cause a small gap; check the `no gap` / `audio gap` lines before changing it.
- Which path left YouTube stuck in fullscreen (before build 56) is not known. A `YouTube still thought it was fullscreen` line in Diagnostics, with the lines before it, would show it.
- A call may still be contested on videos using native audio (500 ms audio-session reclaim loops).
- Adding to an empty queue after a video has finished but is still open doesn't start the new video.
- A system pause in fullscreen landing just before iOS says the app is leaving looks like pressing Pause and then swiping. It stays paused; one press of Play resumes.
- Some older device checks in PLAN.md and TESTING.md (for example §12) are still unticked. Later testing may cover them, but they haven't been matched up.
- A video that started behind the loading cover is muted by the audio gate, and YouTube's player keeps showing itself muted. Handing it back needs `movie_player.unMute()`, not only the gate's release.
- **The player's clock doesn't prove the sound's speed.** At 2x `currentTime` ran at 2x while the sound stayed at 1x, and the 2x check only looked at the clock (build 86). Check what is heard.
- **A tap that changes nothing can still do harm.** Every native video had voice boost's audio tap, also when it was off, and sound drifted from the picture in hidden PiP at other speeds (reported on build 87; the cause inside iOS isn't proven). Attach one only when it is needed.
- **A slow start can be YouTube's stream server, not the bot check.** It may hold back a part nobody asked for lately, then answer it at once seconds later (`1YRxoM-JmvI`, build 90 and again in the simulator). Read the start steps in the log before blaming the request.
- **Check an end of video in every view, not only inline.** YouTube drops `sticky-player` from its player's box when it fills the screen, so the queue no longer knew the player and missed `ended`. Play, pause and seek all worked (build 96).
