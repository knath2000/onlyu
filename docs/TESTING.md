# Acceptance test checklist

Run on the physical iPhone ("Kayla's iPhone"), Debug build, signed in to a Google account with a normal (ad-supported) YouTube profile, on Wi-Fi unless stated. Mark a section as passing only when every row passes. Record date, app build and script versions at the top (visible in the diagnostics sheet from Phase 6; before that, check the bridge logs).

| Run | Date | Build | codec-guard.js | adblock.js | background.js | fullscreen.js | ui-cleanup.js | queue-bridge.js | Pass? |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 |  |  |  |  |  |  |  |  |  |

Test-set note: keep a stable list of at least five videos that normally show a preroll, at least two 10+ minute videos with midrolls, one live stream, and one Short with ads. Links can live in a private note; the list is deliberately not stored in this repo.

---

## 1. Browser shell & sign-in (Phase 1)

| ID | Steps | Expected |
| --- | --- | --- |
| 1.1 | Fresh install, launch | Loads `m.youtube.com` home within a few seconds; no white flash; dark appearance |
| 1.2 | Sign in (Google account with 2FA if possible) | Account chooser and consent screens appear in-app; returns to signed-in YouTube home; no bounce to Safari or the YouTube app |
| 1.3 | Force-quit app, relaunch | Still signed in; home personalised |
| 1.4 | Open a video, like it, save to Watch Later, subscribe to a channel | All actions persist; they appear on youtube.com in a desktop browser |
| 1.5 | Open a channel page and tap an external link in a video description (e.g. creator site) | Stays inside the web view (v1 policy); back gesture returns to the description |
| 1.6 | Tap a link that would open the YouTube app (`youtube://`, "Open in app") | Never leaves Onlyu |
| 1.7 | Tap a `target="_blank"` link / a login popup | Loads in the same web view; no blank window, no error |
| 1.8 | Rotate the phone in the watch page and on home | Layout adapts, no clipped controls, status bar and notch/Dynamic Island area handled |
| 1.9 | Swipe from the left edge | Navigates back within YouTube's history where applicable |
| 1.10 | Check history on youtube.com after watching | Watched video appears (confirms sign-in cookie and watch reporting are intact) |
| 1.11 | No "Open in YouTube app" banner or interstitial appears on home, watch, or Shorts | Banner hidden by `ui-cleanup.js` |

## 2. No ads (Phase 2)

| ID | Steps | Expected |
| --- | --- | --- |
| 2.1 | Play each preroll-test video from cold start | Video starts immediately; no video ad, no overlay ad; no "Skip in…" |
| 2.2 | Play the two long midroll videos for at least 5 minutes | No midroll interruption at any point; playback time continuous |
| 2.3 | Scroll home feed | No "Sponsored"/ad cards; normal videos and Shorts shelves still present |
| 2.4 | Search for commercial terms (e.g. "best laptop", "insurance quote") | No promoted cards at the top of results; organic results load |
| 2.5 | Open a Short known to carry ads, swipe through several Shorts | No ad Shorts/interruptions; no "sticker" ads |
| 2.6 | Play a live stream for 2 minutes | Plays; no ad break at start |
| 2.7 | Watch several videos back to back, including navigation between watch pages | "Ad blockers violate YouTube's Terms of Service" modal never blocks playback; if it flashes it is dismissed and the video continues |
| 2.8 | Leave a video playing untouched for 3+ minutes without touching the screen | "Video paused. Still watching?" either does not appear or is auto-continued; video does not remain paused |
| 2.9 | Captions, quality menu, speed menu, seek bar | Still work normally (adblock did not break player features) |
| 2.10 | Diagnostics / bridge stats after the above | `pruned` counter increases when watch pages load; no script errors in device logs |
| 2.11 | Background the app, reopen, play another ad-bearing video | Pruning still applied (hooks survive SPA navigation and cold page loads) |

## 3. Background play (Phase 3)

| ID | Steps | Expected |
| --- | --- | --- |
| 3.1 | Start a 20+ minute video; lock the screen; wait 10 minutes without touching the phone | Audio continues the whole time; no pause, no "still watching" stop |
| 3.2 | While playing, press Home, then open Settings and another app; wait 5 minutes | Audio continues |
| 3.3 | While playing, open Control Center / Lock Screen | Playback controls and title are shown (system Now Playing); pause and play from there work |
| 3.4 | Background again, then pause from the lock screen; wait 15 seconds | It stays paused (the resume safety net must not override a user pause) |
| 3.5 | While audio is playing in the background, start another audio app (or Siri) and then stop it | Onlyu does not crash; playback resumes or can be resumed from the lock screen |
| 3.6 | Start a video, background the app for 1 minute, foreground it | Video is still at the expected position; picture and controls work |
| 3.7 | Repeat 3.1 on cellular data | Same result |
| 3.8 | Unplug/replug headphones or change audio route (AirPods, speaker) while backgrounded | Audio continues on the new route; pause from headphone button works |
| 3.9 | While a video is playing, lock the screen and do not touch anything | Audio keeps playing on its own (no need to tap play on the lock screen) |
| 3.10 | While a video is playing, press Home and open another app; do not touch the Dynamic Island | Audio keeps playing on its own |
| 3.11 | Pause from the Lock Screen / Dynamic Island, then wait and play again | Stays paused until you press play; pressing play resumes audio in the background |
| 3.12 | Look at the YouTube web header on home / watch / search | No "Open App" pill; search, menu and YouTube logo still visible and tappable |
| 3.13 | Browse home feed / search / watch-next; leave thumbnails on screen and scroll slowly | No thumbnail starts playing video or audio; thumbnails stay static images; tapping one opens the watch page; the watch-page player and Shorts still play normally |

| 3.14 | Immediately after swiping home, pause from Dynamic Island or Control Center; wait, then return to Onlyu | Playback stays paused until explicitly played |
| 3.15 | Open a video from browse, then open the player settings gear and change a setting | Audio begins when the watch page is revealed; playback continues through settings |

## 4. Fullscreen & Picture-in-Picture (Phase 4)

| ID | Steps | Expected |
| --- | --- | --- |
| 4.1 | In a watch page, tap the fullscreen button | Enters iOS's native fullscreen player; video fills the screen; plays |
| 4.2 | In the fullscreen player, tap the PiP button | Video moves to a floating PiP window and keeps playing |
| 4.3 | With PiP showing, press Home and open another app; wait 2 minutes | PiP stays visible and playing |
| 4.4 | Drag PiP to a corner, then tap it to return | Returns to the app/fullscreen player with video playing |
| 4.5 | Close the PiP window with its close button | Playback stops; returning to Onlyu shows a usable watch page (not a black stuck player) |
| 4.6 | Enter PiP with a captioned video | Captions remain visible in PiP or are restored in the watch page afterward (note which) |
| 4.7 | In the native fullscreen player, open the AirPlay route picker | Lists devices; no crash if none available |
| 4.8 | In a watch page (not fullscreen), tap the PiP button immediately left of the CC button (the autoplay toggle stays to its left) | PiP icon is clearly spaced between the autoplay toggle and CC (no overlap: autoplay — PiP — CC — gear; diagnostics logs `PiP spacing: shifted control left by …`); video enters PiP directly and **stays** in PiP (does not snap back to the inline player); the button shows active state; diagnostics logs `PiP button added before CC button (…)`, `enterPiP: webkitSetPresentationMode("picture-in-picture") requested`, `PiP started (presentationmodechanged -> picture-in-picture)`, and any `PiP guard: suppressed …` lines |
| 4.8b | Re-test the fullscreen system PiP button | PiP stays open instead of snapping back to the inline player; diagnostics may show `PiP guard: suppressed webkitpresentationmodechanged(picture-in-picture)` and/or `suppressed webkitSetPresentationMode("inline")` |
| 4.8c | Close PiP with its close button or tap the PiP window to return | Playback stops or returns inline as expected; the watch page restores with usable controls, captions and quality; logs `PiP ended (…)` |
| 4.9 | Rotate while in PiP and after returning | PiP window and watch page adapt; no clipping |
| 4.10 | Play a Short, then a normal video, then try fullscreen | Normal video fullscreen works; Short behaviour documented without crash |

## 5. Queue (Phase 5)

Rows 5.1–5.13 are in v0.6.0 (build 20).

| ID | Steps | Expected |
| --- | --- | --- |
| 5.1 | On the home feed, tap ⋮ ("More actions") on a video | YouTube's bottom sheet opens with **"Play next in queue"** then **"Play last in queue"** as its first two rows (queue-style icons, same row height/style as YouTube's own rows), followed by YouTube's original rows (Save to Watch Later / Save to playlist / Share when signed out); the sheet is fully visible, not clipped; diagnostics logs `queue actions injected (list) for <id> …` |
| 5.2 | Tap ⋮ on a related video on a watch page ("Action menu") | Same two queue rows at the top, matching the related-row bottom-sheet style, sheet grows upward without clipping; tapping a queue row closes the sheet |
| 5.3 | With a video playing, tap ⋮ → "Play last in queue" on two different feed/related videos | The playing video is seeded as the current item; both videos appear below it in the order added; the queue pill appears above YouTube's tab bar reading `Queue • 1/3` (the number grows as items are added: `1/3` → `1/4`); diagnostics logs `queued (addLast): <id> "<title>"` |
| 5.4 | Add a video with "Play next in queue" while others are already queued/waiting | The new video is placed immediately after the current item (before previously appended items); re-adding a video already in the queue moves it instead of duplicating it |
| 5.5 | On the home feed with nothing playing, tap ⋮ → "Play next in queue" / "Play last in queue" | Video is added as the current item, starts playing in the watch page and the pill appears reading `Queue • 1/1` |
| 5.6 | Tap the queue pill | Queue sheet slides up (dark #0F0F0F): drag handle, header `Queue` + `• n/total`, X close, repeat + shuffle icons (left) and ⋮ menu with "Clear queue" (right); list rows show a ≡ drag handle, 16:9 thumbnail with duration badge, 2-line title, channel, trailing ⋮; the current row has a gold thumbnail ring and a gold waveform badge instead of the duration; the pill hides while the sheet is open and returns on close |
| 5.7 | Drag a non-current row by its ≡ handle onto another upcoming row, including the last one | It takes that row's place, so the end is reachable; the current (playing) row never moves and upcoming rows cannot be moved above it; the new order persists after relaunch |
| 5.8 | Tap a row's ⋮ → "Remove from queue" | Row disappears; the header count updates; the removed item stays gone after relaunch; the current row's menu only offers Play now/Replay (no Remove) |
| 5.9 | Tap a queued row (not the current one) | Sheet closes; that video becomes the current item (gold ring, `Queue • n/total` advances) and starts playing in the page; no double audio |
| 5.10 | Play a queued item through to its natural end | The next item starts automatically within a few seconds with audio; current marker and pill count advance; diagnostics logs `auto-advance → "<title>" (n/total)`; when the last item ends the queue clears and YouTube's own autoplay continues (`queue finished`) |
| 5.11 | With repeat on, let the last item end; with shuffle on, let items end | Repeat wraps to the first item; shuffle plays every remaining item once (with repeat, a new shuffled round follows); toggling repeat/shuffle is reflected by the icon colour (white = on) and persists |
| 5.12 | With the native queue empty, let a normal video end; play a YouTube playlist | Nothing native interferes: YouTube's own autoplay/playlist advances exactly as before; opening an unrelated video while a queue is active makes it the current item and the queue continues after it |
| 5.13 | Force-quit and relaunch after 5.3/5.7/5.8 | Queue items, order, current item, repeat and shuffle are restored from `Application Support/Onlyu/queue.json`; the pill reappears |

## 6. Stability & polish (Phase 6)

| ID | Steps | Expected |
| --- | --- | --- |
| 6.1 | Continuous mixed session: 20 minutes of video, background audio, PiP, queue advances, rotation, lock/unlock | No crash, no hang; audio never stuck; memory returns to baseline after leaving watch pages |
| 6.2 | Launch from cold start | Reaches YouTube home in a reasonable time (note seconds); no flash of white |
| 6.3 | Diagnostics sheet | Shows all seven script versions, rule list compiled + count, prune/dismiss stats, current URL, recent logs; "Reload page" works; "Copy diagnostics" produces text |
| 6.4 | Turn airplane mode on, play a cached-free page, turn it off | Graceful offline page; reconnect works without relaunch |
| 6.5 | 20 minutes of background audio | Battery drain acceptable (record %/20 min for comparison) |
| 6.6 | Re-sign cycle: wait for 7-day expiry (or revoke profile), run `scripts/run-device.sh` | App reinstalls and launches; signed-in account and queue are still there |
| 6.7 | Play a 1440p/2160p test video on the iPhone 14 Pro (A16) (e.g. `n-r3ShtkYCw`) and open YouTube's quality menu | 2160p is offered; selecting it plays with no visible stutter for 60+ s; Stats for nerds shows `vp09` at 2160p and Framedrop stays 0 |
| 6.8 | Check Stats for nerds and diagnostics after 6.7 | `Video: … vp09.00.…` (VP9, hardware-decoded), not `avc1`. Diagnostics has `codec guard v0.2.0`; `codec guard installed; native hardware policy=true; VP9/AV1 left to WebKit` and no `hid 10-bit VP9` line unless an HDR/10-bit video was played |
| 6.9 | Scroll the home feed and watch a 1080p video for 5 minutes; open/close the three-dot menu and tap the PiP button | No scroll jank or playback stalls; PiP button appears spaced between autoplay and CC; queue rows still inject and close the sheet; thumbnails remain static |
| 6.10 | On an A17 Pro or later device (if available) | Hardware AV1 is allowed (4K AV1 offered); on A16 AV1 stays unavailable (`av01` false) and VP9 is used at 2K/4K |
| 6.11 | 10-bit/HDR 4K video on the A16 | If it plays, watch for stutter: 10-bit VP9 is software unless the native policy is active. If it stutters, the JS fallback should be hiding it (`codec guard: hid 10-bit VP9 …`) — check diagnostics |
| 6.12 | Measure smoothness objectively if 2K/4K looks janky | `video.getVideoPlaybackQuality()` dropped frames staying near 0 while `requestVideoFrameCallback` intervals > 20 ms means main-thread jank (injected scripts), not decode |

## 8. Miniplayer & top-controls portal — Stage 2 dual-webview (v0.9.9, build 32) — ✅ confirmed on device

Use a normal long-form video (not a Short, not made-for-kids). The build 27 top-controls portal checks remain valid inside the watch web view. **The full Stage 2 flow was confirmed working on the phone by the user on 2026-12-20 (build 32).** `fullscreen.js` v0.2.7 (controls auto-hide, rows 8.0–8.0c) was installed on the phone and accepted by the user on 2026-12-20. **The YouTube-app-style card and play/pause glyph fix (`miniplayer.js` v0.7.0 + v0.7.1, rows 8.3–8.5) were installed and confirmed working by the user on 2026-12-20.** **The paused-video chevron entry and in-card resume (`miniplayer.js` v0.7.2, row 8.4a) were installed and confirmed working by the user on 2026-12-20 (user: "Awesome job that worked great"); the ended/cued refusal in row 8.4b is covered by harness §3 but has not been separately confirmed on device.** **Watch-page scroll-away (`miniplayer.js` v0.7.3 + v0.7.5, row 8.9b) was installed and confirmed working by the user on 2026-12-21 (user: "Awesome job that worked"): the player and the "All / From channel / Related / For you" chips row both scroll out of view with the page; v0.7.4 was a wrong-selector attempt (inner chip-bar) superseded by v0.7.5.**

| # | Step | Expected |
| --- | --- | --- |
| 8.0 | With a video playing (embedded player, not the Safari fullscreen player), leave it untouched | Pause / play / skip / scrub and the top row (chevron, autoplay, CC, settings, PiP) are hidden; a short tap anywhere on the video brings both groups up together and both disappear again after about a second; tapping again while they are up hides both at once; a swipe that starts on the video scrolls without toggling the controls |
| 8.0b | Pause the video, wait, tap twice; resume playback | Pausing brings both groups up and they stay until tapped; a tap hides them and another shows them, the video staying paused; after pressing play both hide about a second later |
| 8.0c | Tap the top row, then tap CC, settings gear, autoplay toggle and the PiP button while playing | Each runs its own action (captions toggle, quality menu, autoplay toggle, PiP) with the top row still up; an open settings menu keeps both groups visible until it is dismissed, then they auto-hide; a press-hold on the scrubber keeps them up until release |
| 8.1 | While the controls are shown, look at the top row of the player | The chevron (round, translucent) sits at the top-left; autoplay, CC, settings and the PiP button are visible next to it, none covered or shifted (`PiP spacing: shifted control … chevron` must not appear); Diagnostics `hit test (placed)` shows `hit=self` for each |
| 8.2 | Open a video from the home feed | The video opens full-screen in the **watch web view** over the home feed; diagnostics logs `browse tap → openWatch <id>` (queue-bridge), `open <id> (browse-tap)`, and the watch web view loads `/watch?v=<id>`; the home page is not navigated or reloaded |
| 8.3 | Tap the chevron | The watch web view shrinks into the bottom-right card (`min(58vw,300px)`, 16:9, opaque black, 18 pt continuous rounded corners) over the home page — the home feed is revealed underneath at the same scroll position with no reload; playback never stops; diagnostics logs `chevron tapped (click|touchend)`, `entered miniplayer`, `card active`, `miniplayer card frame WxH`; the chevron hides |
| 8.3a | Look at the card while a video is playing | Only the video and two big translucent dark circles are visible: pause icon top-left, X top-right. No autoplay/CC/gear row, no scrubber/progress bar, no YouTube play/skip overlay, no page content bleeding through the card, and no square corners |
| 8.3b | Scroll the home feed while the card is up | The card stays pinned bottom-right over home and keeps playing; the home DOM/scroll are untouched (browse web view never navigated) |
| 8.4 | On the card: tap pause then play | Top-left glyph is the **pause** icon while the video is playing (on activation, after resume, and after an external pause/resume); tapping pause pauses playback and flips it to the play triangle; tapping play resumes and flips back to pause. Diagnostics logs `card button → pause|play (video=1 paused=… ended=… playerState=…)` on each transition |
| 8.4a | Pause the video in full-screen watch, then tap the chevron | ✅ confirmed on device 2026-12-20: the card opens with the video still paused at the same frame (it does **not** auto-resume); the top-left button shows the **play** triangle; diagnostics log `entered miniplayer` (no `failed`). Tapping the card's play button starts playback right inside the card and flips the glyph to pause |
| 8.4b | Let a video end (or open before playback starts), then tap the chevron | Nothing happens: no card, the player is not minimized; diagnostics log `chevron → miniplayer failed (not-playable)` (covered by harness §3; not separately confirmed on device yet) |
| 8.5 | Tap the card's X | Playback stops; diagnostics `card closed (close)` and `dismissed (miniplayer-close; retained)`; the watch web view is hidden/suspended behind home (retained for the next SPA open) and home is exactly as left |
| 8.6 | Open the card again and tap the card body (video area) | Diagnostics `card tap expand (pointerup|touchend|click)`, `card closed (expand)` then `expanded watch view (miniplayer-expand)`; the same watch web view grows back to full-screen with the watch page still mounted — the player keeps playing (no reload, no re-buffer, no white flash) |
| 8.6b | On the card, tap the pause/play and X buttons, then an empty card spot | Button taps run their own action and the card does **not** expand; control taps log `card tap ignored (… control=…)` at most once per second, with no `card tap expand`; an empty-spot tap expands |
| 8.7 | While in full-screen watch, tap YouTube's back arrow (or swipe from the left screen edge) | `watch back → watchExit` / `dismissed (watch-back|edge-back)`; the watch web view is hidden/suspended (retained) and home is still exactly as left (no reload, same scroll) |
| 8.8 | In full-screen watch, tap a related video | It plays inside the same watch web view (`/watch?v=…`); minimizing from it still works as in 8.3 |
| 8.9 | Swipe down on the video, on comments, and on the feed | Nothing minimises; scrolling and double-tap seek behave as before |
| 8.9b | In full-screen watch with a video playing, scroll down through the title, description, "All / From channel / Related / For you" chips row and comments, then back up | The player (with its chevron/top controls) and the chips row move up and out of view with the page instead of staying pinned at the top; comments can be read at the top of the screen; scrolling back up restores them; playback continues throughout. Shorts stay pinned, and the miniplayer card stays pinned bottom-right after entering via the chevron and when expanded again |
| 8.10 | With the card open: rotate, background the app for 30 s, enter PiP if possible | Card re-anchors (frame recalculated on layout), audio continues, no crash |
| 8.11 | Diagnostics | `miniplayer v0.7.6`, `watch-router v0.3.0`, `watch-lifecycle v0.2.0`, `tab-bar v0.1.0`, `fullscreen v0.2.7` installed (install counts double because both web views inject the scripts); logs include `browse tap → openWatch …`, `open … (browse-tap)`, `miniplayer card frame WxH`, `expanded watch view (miniplayer-expand)`, `dismissed (… )`; top-control portal logs as in 8.0–8.1 |
| 8.12 | Look at the bottom bar on Home, Subscriptions, Shorts and You | Pinned native bar matches YouTube's pivot bar: dark navy frosted gradient, hairline top, exact Home/Shorts/Subscriptions vector icons (outline inactive, filled active), white labels, signed-in avatar circle (K) under You; YouTube's own bar is not visible beneath it; no extra bottom gap in feeds |
| 8.12a | Tap each of Home, Shorts, Subscriptions and You | Each switches destination via YouTube's SPA (no page reload / no home refresh), the selected tab's icon turns filled and label/avatar state follows `aria-selected`; diagnostics log `tab select <key>` and `select <key>` |
| 8.12b | Open a video in full-screen watch, then tap any bottom-bar tab (or the top-left YouTube logo) | The watch view shrinks into the miniplayer card (playback keeps running), the browse view switches to the chosen tab underneath, and diagnostics log `select <tab>` / `miniplayer card frame …`; the top-left logo does not navigate the watch view to a fresh home. If the watch page cannot enter the card, it is dismissed after ~0.7 s and the tab still switches |
| 8.12c | With a video in the miniplayer card and the queue pill visible | The card and queue pill sit above the native bottom bar without touching/being covered by it; tapping tabs while the card is up switches the browse tab and keeps the card playing |
| 8.13 | Open a video from the feed | The tapped thumbnail with a spinner covers the screen immediately; the watch page appears as a finished screen (primary UI + playback together, no black frame or video-before-UI paint); diagnostics logs `ready <id> in Nms (…; route=… ui=… video=… frame=…)`. The first watch open is a document load (`document load <id>`); after closing and opening another video, diagnostics log `route via retained watch page` and `ready …` without a new `document load`, and the page changes without the prior video/UI flashing |
| 8.13a | Open a video, back out, wait a moment, open a different video; repeat several times | Each open uses the retained page (no full YouTube reload), cover reveals when UI+playback are ready, audio starts for the requested video exactly once, and no audio from the previous/hidden video leaks while browsing. If the target is still buffering after 0.8 s of UI readiness, the cover clears at that point and YouTube's own spinner is visible; an error/timeout never traps the cover (6 s cap) |
| 8.13b | Queue play / auto-advance and miniplayer reopen | Queue playback uses the same cover + SPA path; reopening the same video from the miniplayer expands it in place without reload; closing the miniplayer retains the watch page |
| 8.14 | Dismiss the watch page, use home for several minutes, then receive a memory warning (or simulate low memory) | Diagnostics logs `released retained watch view (memory-warning)`; home is unaffected; the next video open hard-loads and works normally |
| 8.15 | Launch with `ONLYU_WATCH_PERF=1` | Diagnostics shows timestamped `watch-lifecycle perf navigate / spa-ready / route / ui / playing / frame / autoplay-nudge` log lines alongside native `ready … in Nms` timings; with the flag absent, those JS perf lines are not emitted |

**Device confirmation (2026-12-22):** the user confirmed the faster watch opening and synchronized reveal flow works on the phone ("So far everything so good"). Rows 8.13–8.13b are confirmed by normal use; the memory-warning release path in 8.14 remains a code-path check unless explicitly observed in Diagnostics.

### First-open watch prewarm (Step 4) — device-tested in normal use, full matrix pending

**Device feedback (2026-12-22):** the user reported the first-open prewarm flow **"Seems to work better"** on the phone. The remaining rows below (cellular transfer, Low Data Mode, env overrides, immediate-tap/background/memory-warning edge cases, and timing comparison) are still pending explicit device checks.

Prewarm runs automatically on Wi-Fi and cellular after browse settles (~1.7 s) and loads only a hidden YouTube home shell (never a video). When ready, the **first** watch open uses the retained SPA path; a tap before/during prewarm cancels it and hard-loads normally. Diagnostics snapshot shows `Watch prewarm: <state>`. `ONLYU_WATCH_PREWARM=0` disables, `ONLYU_WATCH_PREWARM=1` forces prewarm in Low Data Mode whenever the network is satisfied.

| # | Step | Expected |
| --- | --- | --- |
| 8.16 | Cold launch on Wi-Fi, wait for home to settle (~2 s), open the first video | Diagnostics logs `prewarm scheduled (delay=1.7s, network=wifi, constrained=0)`, `prewarm start (home shell)`, then `prewarm ready in Nms`; the first open logs `route via retained watch page` and **no** `document load`; `ready <id> in Nms` first-open timing improves vs cold load; snapshot shows `Watch prewarm: ready` |
| 8.16a | Cold launch on cellular, wait to settle, open the first video | Prewarm runs automatically (`network=cellular`); first open uses the SPA path (no `document load`) and `prewarm ready` appears; note the shell resource count/bytes in Web Inspector |
| 8.16b | Low Data Mode on cellular, cold launch | Logs `prewarm skipped (low-data-mode)`, snapshot `Watch prewarm: skipped (low-data-mode)`, no extra watch web view; first open cold-loads normally |
| 8.16c | `ONLYU_WATCH_PREWARM=1` in Low Data Mode/cellular | Prewarm schedules and reaches ready (`constrained=1`); first open uses the SPA path |
| 8.16d | `ONLYU_WATCH_PREWARM=0` | No active prewarm scheduling/start/extra web view; logs `prewarm skipped (disabled)`; snapshot `Watch prewarm: disabled`; first open cold-loads normally |
| 8.16e | Tap a video immediately after launch (before/while prewarm is scheduled) | Logs `prewarm cancelled (user-open)`; no prewarm starts afterward; video opens normally |
| 8.16f | Tap while the hidden home shell is still loading | Target hard-loads immediately into the watch view; no stale warm-shell `watchShell`/commit attaches to or reveals the target request; cover/reveal follows the normal flow |
| 8.16g | Background the app during scheduled/loading | Scheduled: `prewarm cancelled (background)`, no new prewarm starts. Loading: no new prewarm starts after return; timeout/release cleans up the hidden shell if it did not become ready |
| 8.16h | Trigger a memory warning after `prewarm ready` | Logs `released prewarm shell (memory-warning)`, snapshot `Watch prewarm: released`; next open cold-loads; no immediate restart that launch |
| 8.16i | Browse home normally after prewarm ready (no video open) | No hidden audio or video prefetch, no home UI/interaction regression, acceptable scroll performance |
| 8.16j | Compare first-open timings (record `ready <id>` and route/UI/video/frame breakdown) | Cold open vs Wi-Fi prewarm vs cellular prewarm recorded; if cellular shell transfer is significant, follow the prewarm-only content-rule mitigation in the Step 4 plan (do not block YouTube API/player scripts or `googlevideo`) |
| 8.16k | Launch with `ONLYU_WATCH_PERF=1` and inspect diagnostics | Existing perf timestamps plus `watch-lifecycle perf router-ready …` appear; `ONLYU_WATCH_PREWARM=0` still skips prewarm under perf |

**Historical (v0.9.5–v0.9.8, superseded):** single-webview attempts to navigate back to home on
minimize are documented in PLAN.md "Why not single-webview" — they failed because YouTube's SPA
destroys the watch player when leaving `/watch` for home. Do not test those paths; the Stage 2
dual-webview flow above replaces them.

## 9. Native AVPlayer handoff & lock-screen Now Playing (v0.9.9, build 37) — ✅ confirmed on device 2026-12-20

**Confirmed on the phone by the user on 2026-12-20 (build 37, `native-audio.js` v0.2.1-spike, `background.js` v0.5.0; user: "Awesome job that seemed to work").** The device log from that run:

- handoff yield at `webT=1.86`; native `seek finished target=1.86`; `now playing: exclusive audio session ok (handoff) (category=Playback/MoviePlayback options=exclusive live=exclusive activated=1)` while the page was already muted/paused.
- `handoff LEAVE unmuted playerT=1.86 webT=1.86 delta=-1ms rate=1.0 tcs=playing sessionOK=1 ... loaded=[0.00+370.36]` — native actually playing immediately.
- Every 500 ms tick stayed `options=exclusive live=exclusive` and `playerT` advanced under lock: `1.95 → 2.57 → 3.62 → 4.67`.
- Unlock: `handoff ENTER playerT=4.99`, `didBecomeActive (audio session restored to inactive mixable, wasExclusive=1)`, `handoffReturn time=4.99 playing=1`, `video.play resolved t=4.99` — web playback resumed at the native clock.

This confirms the build 36 failure (native `playerT` frozen at 2.75 for the whole lock) is fixed: the exclusive category upgrade no longer stalls AVPlayer, WebKit did not reclaim the session during this run, and the web video hands back at the native clock. Lock-screen pause/play/scrub (`remote pause/play/seek` log lines) has **not** been separately exercised in a device log yet; the commands stay installed and the 500 ms refresh re-adds them.

| # | Step | Expected |
| --- | --- | --- |
| 9.1 | Play a video (including unmuting just before playback starts), lock the screen | Audio continues; diagnostics shows `handoff LEAVE unmuted ... tcs=playing sessionOK=1`, then `handoff tick ... tcs=playing ... playerT` rising with `session=... options=exclusive live=exclusive` every ~1 s |
| 9.2 | Look at the lock screen while audio plays | Title, channel, advancing scrubber and pause glyph are shown (Now Playing owned by Onlyu, not WebKit) |
| 9.3 | Pause, play, and scrub from the lock screen | Diagnostics logs `remote pause`, `remote play`, or `remote seek`; native audio follows; Now Playing state flips to paused/playing |
| 9.4 | Unlock the phone | Diagnostics logs `now playing cleared`, `handoff ENTER playerT=…`, `didBecomeActive (audio session restored to inactive mixable, wasExclusive=1)`, `handoffReturn time=… playing=1`; web video resumes at the native clock without an audio interruption and foreground audio keeps working |
| 9.5 | Lock while the AVPlayer item is still preparing, or when the native player fails/stalls | Native queues the page yield until `readyToPlay`, or aborts (`handoff ABORT reason=not-ready` or `reason=native-not-playing`); `background.js` resumes the web video; no silence and no double audio |

## 10. No-candidate lock / handoff confirmation regression (build 38) — ✅ confirmed on device 2026-12-21

**Bug:** on a video whose player response has no direct audio URL (SABR-only) and whose alternate clients all fail (`LOGIN_REQUIRED` / `ERROR`), clicking the video, unmuting, letting it play and locking the screen paused playback completely. The page counted the response as a candidate, paused + muted the web video for a handoff native could not accept, and `background.js` stood down (`skip:handoff-active`); native silently rejected `handoffStart` on the video-ID mismatch, so no `handoffReturn` ever came on unlock.

**Fix (build 38, `native-audio.js` v0.2.2-spike, `background.js` v0.5.1):** only a posted candidate or a native-prepared video ID can trigger a yield; `handoffStart` must be explicitly accepted or rejected, with a page-side 700 ms ack-timeout rollback and foreground rollback; native never unmutes without the page yield; SPA video changes invalidate the stale native candidate; `background.js` runs the handoff enter hook before deciding whether to resume. **User confirmed on the phone 2026-12-21 that the same unmute → play → lock flow now works.**

| # | Step | Expected |
| --- | --- | --- |
| 10.1 | Play a video with no direct audio URL (SABR-only, alt clients fail), unmute, let it play, lock | No page yield; diagnostics shows `handoff not armed (no native candidate); web fallback stays in control` and the normal lock fallback resumes audio through `background.js` |
| 10.2 | Force a rejected/mismatched handoff or remove the ack | Page logs `handoff rejected by native reason=…` or `handoff ack timeout …`, then `handoff rollback (…) -> restoring web video`; video resumes unmuted and `__onlyuHandoff.active()` is false |
| 10.3 | Lock during AVPlayer preparation with a real candidate | `handoffStart queued until native player ready` → `handoff accepted by native` → handoff starts; if it aborts, `handoffReturn` restores playback |
| 10.4 | Return to the foreground during an unreturned yield | Page logs `enter foreground with unreturned yield` and restores mute + playback; no stuck paused/muted player |

## 10b. Web-fallback lock-screen controls & readiness-gated yield (builds 39–41) — ✅ confirmed on device 2026-12-21

**Failure chain:** build 39 installed `WebFallbackRemoteControl` under the mixable session (`session=… live=mixable`) and logged no `remote-control: pause received` — a mixable app cannot receive lock-screen remote commands. Build 40 upgraded to exclusive and fixed candidate provenance (`nativeCandidate`), but that made the page yield immediately on lock (`handoffStart … prepared=0`) while the alternate-client AVPlayerItem stayed `item=unknown`; the 1.8 s `not-ready` abort returned to a frozen web clock, producing ~2 s of silence and no usable lock screen. Build 41 gates the yield on native readiness: with a candidate but `prepared=0` the page logs `handoff pending native readiness; web stays playing` and leaves the web video playing; it yields only once `setPrepared(true)` arrives while backgrounded. If the player never becomes ready, nothing was paused/muted (`handoff ABORT reason=not-ready yielded=0`, no stall).

**Device result (build 41):** user confirmed "lock screen controls show and video plays and pauses from lockscreen fine". Log highlights: `remote-control: installed (web fallback) exclusive=1 session=category=Playback/MoviePlayback options=exclusive live=exclusive activated=1`; `now playing: published … state=playing` then `state=paused` after the user pause; system pause at `elapsed=3166` treated as user pause; `audio interruption began (reason=0 … otherAudio=true nativePrepared=0)` immediately after entering background before the 500 ms re-assert (`remote-control: exclusive session re-asserted ok=1 … live=exclusive`), playback and controls still fine; `handoff ABORT reason=not-ready yielded=0` with `t` advancing normally (no frozen clock). Alt-client `IOS_PRODUCER` candidates still stay `item=unknown` for headers and plain variants (errorLog/accessLog none) — they are safely bypassed by the readiness gate until AVFoundation item readiness is solved.

| ID | Steps | Expected |
| --- | --- | --- |
| 12.1 | Open a video from home (SABR/no direct URL → native alt client candidate), unmute, lock | `handoff pending native readiness; web stays playing`, `remote-control: installed (web fallback) exclusive=1 … live=exclusive`, `now playing: published … state=playing`; audio keeps playing |
| 12.2 | Lock-screen pause (within 1.5 s and after 3 s), then play | `remote-control: pause received (web fallback)` → `-> handled`; `remote pause -> paused video (explicit user pause; transition undo disabled)`; `now playing … state=paused`; stays paused through the 3 s window. Play resumes (`remote-control: play received (web fallback)` → state=playing) |
| 12.3 | Unlock | `now playing: cleared (web fallback)`, `remote-control: removed`, `didBecomeActive (audio session restored to inactive mixable, wasExclusive=1)`, `enterForeground: cycle reset`; foreground audio still works |
| 12.4 | Alt candidate never becomes ready (item=unknown through timeout+2s retries) | `handoff ABORT reason=not-ready yielded=0`; no `handoffStart`, web video never muted/paused, no stall |

## 11. Native AVPlayer video player — Phase 0 spike (2026-12-21) — ❌ NO-GO, DORMANT

**Status 2026-12-21: NO-GO for direct URLs, dormant** (HLS was not tried then; see §38). Phase 0/0.1/0.2 results: Test L/L2 native mechanics + overlay passed; page response is SABR-only for adaptive formats; the only direct muxed URL is itag 18 (360p, `n=1`) returns HTTP 403 with cookies and from page JS; 11/11 alternate clients rejected (`LOGIN_REQUIRED`/400/403/UNPLAYABLE). The diagnostics section and `native-video.js` injection are hidden unless Onlyu is launched with `ONLYU_NATIVE_VIDEO_SPIKE=1`. The checklist below is kept for reference only.

To re-enable the dormant spike: launch with `ONLYU_NATIVE_VIDEO_SPIKE=1` (e.g. `ONLYU_NATIVE_VIDEO_SPIKE=1 scripts/run-device.sh` or the Xcode scheme environment), then open a video and use three-finger double-tap Diagnostics.

Open a normal video in the watch view, then open Diagnostics (three-finger double tap) and use the
**Native video spike (Phase 0)** section. Close the sheet to watch native playback; reopen
Diagnostics to stop it. Results appear in Recent logs and Copy diagnostics.

| # | Step | Expected |
| --- | --- | --- |
| 11.1 | Run **Probe formats** on a normal video | Status changes to `probe done`; logs show one `alt client=<name> status=… serverAbr=… audio=… videoAvc=… muxed=…` line per client with format summaries, then `probe client=… http=206/200` and a `WIN` line for the chosen muxed/video/audio formats |
| 11.2 | Run **Test A: muxed MP4** and close the sheet | Native video appears in the exact player rect with audio; the web `<video>` pixels are hidden; diagnostics logs `overlay mount`, `rect …`, `build muxed item`, `item status=ready`, `play called`, `tcs=playing`, then `tick` lines every ~1 s with advancing `t`, `observed` bitrate and `dropped` frames |
| 11.3 | Tap **Stop native / restore web** (reopen diagnostics) | Logs `spike stop`, `overlay exit restoreWeb=1`, `overlay unmount`; the normal YouTube web player is visible again, unmuted and playing where it was before the spike (or paused if it was paused) |
| 11.4 | Run **Test B: H.264 video + AAC audio (composition)**, close the sheet | Logs `build adaptive composition …`, `item status=ready`, `play called`, `tcs=playing`, ticking `t` and audio + video visible; seek/rotation/overlay check while running if possible |
| 11.5 | Run **Run A then B (15s each)** | A plays ~15s then `result advanced=1`; B starts and plays ~15s then `both-done`; sheet shows status transitions; no double audio |
| 11.6 | While native overlay is active, lock the screen / background | `native-audio.js` logs `hook LEAVE skipped: native video overlay active` (audio handoff stands down); no second AVPlayer unmutes; native playback behavior is recorded for the Phase 0 report |
| 11.7 | A video with no direct URL / SABR-only / live stream | Logs `muxed: no playable…`, `adaptive: no playable…`, or client `FAILED` lines; spike stops cleanly and restores the web player with no stuck paused/muted video |
| 11.8 | Diagnostics scripts | `native-video v0.1.0-spike` (and `native-audio v0.2.3-spike`) installed in the watch view; `native-video` logs appear in Recent logs |

| 11.9 | Run **Probe formats** again after Phase 0.1 | Logs include `cookie check total=… relevant=… headerBytes=… domains=… pageLoggedIn=… sessionIndex=…`, `nvideo: page formats …` / `page response … serverAbr=… audioMp4=… videoAvc=… muxed=…`, plus `alt client=WEB` (using the page's own `INNERTUBE_CONTEXT`), `MWEB`, `TVHTML5_SIMPLY_EMBEDDED_PLAYER`, `ANDROID_TESTSUITE` lines |
| 11.10 | Run **Test L: local clip (muxed MP4)** and close the sheet | A 15 s colour-bar clip with a 440 Hz tone plays visibly in the player rect through the transparent watch web view; logs show `local test start … mux=1 videoOnly=1 audioOnly=1`, `local muxed item built`, `item status=ready`, `tcs=playing`, ticking `t`; after 15 s `local-done` restores the web player |
| 11.11 | Run **Test L2: local clip (video+audio composition)** | Logs `composition built local bundled video+audio`, `item status=ready`, `tcs=playing`, visible video + audio, then `local-done` restores web |
| 11.12 | While Test L is playing, tap/pause/scroll in the watch view | The native layer remains aligned in the rect; web video stays hidden while active; stop/restore returns to YouTube's web player |

| 11.13 | Run **Probe formats** after Phase 0.2 | Logs show `page direct url client=PAGE itag=18 … keys=[…]` (query parameter names only), `page fetch probe trigger/started id=…`, then `page fetch probe result id=… ok=0/1 http=… host=… keys=[…] bytes=… contentType=…`; native probe lines show `probe client=PAGE itag=18 … mode=headers http=… cookie=1 keys=[…]` (previously cookie=0) |
| 11.14 | Compare `page fetch probe result` vs native `probe client=PAGE … mode=headers` for itag 18 | Both should show the same HTTP status if headers/cookie are the issue; if page fetch is 206 but native is 403, the page's browser fetch context/headers differ; if both 403, the URL needs nsig/PoToken and direct playback is blocked |

**Phase 0 go/no-go (fill after device run):** record whether Test A and/or Test B played, seeked,
locked, achieved acceptable quality/throughput, and whether the overlay/touch surface worked.

## 12. Playback continuity after rapid actions

The playback transition changes address stale lifecycle callbacks, native seek completion after a pause, remote command ownership while handoff is pending, and restoring the correct web video after navigation. Explicit pauses are preserved through background and interruption recovery. Locking with a paused video now installs web fallback controls when a playable video exists.

The signed Debug build compiled and installed on the paired iPhone. Device verification of these scenarios is pending.

- Lock and unlock immediately, then repeat while playback is starting. Check that audio and controls match the final app state.
- Pause during handoff or seek, then play again from the lock screen. Confirm no unexpected restart after pausing.
- Pause before locking and confirm lock-screen play resumes the video.
- Switch videos or dismiss the watch view during a handoff. Confirm the new video keeps its own position and playback state.
- Interrupt audio with another app or a call. Pause during the interruption and confirm playback stays paused afterward.

## 13. Paused playback across app transitions

**Device-confirmed on the paired iPhone, 2026-12-23.** Pausing before locking
keeps playback paused. The native fullscreen pause → switch apps flow also
stays paused without repeated play/pause cycles.

- Play, pause, then lock the screen. Verify silence and paused state on return.
- Enter native fullscreen, pause, then immediately switch apps. Verify no
  automatic restart or repeated play/pause on return.
- Repeat after waiting a few seconds before switching.
- Play without pausing, then lock or switch apps. Verify background audio continues.
- Resume manually and repeat. Run `bash scripts/test-scripts.sh` for the
  simulated transition and handoff checks.

Fullscreen native controls can omit DOM clicks. `background.js` v0.5.4
preserves a pause observed in native fullscreen before departure, including
when the pause event is delayed. The early-unmute recovery in
`native-audio.js` also stands down for fullscreen or explicit pauses.
This conservative behavior can leave playback paused if iOS pauses it just
before departure while fullscreen is active.

## 7. Smoke test for the weekly re-sign

1. Play the first ad-test video; confirm a few minutes of uninterrupted playback.
2. Lock the screen for 2 minutes; confirm audio continues.
3. Enter fullscreen → PiP → press Home; confirm the PiP window keeps playing.
4. Queue two videos and confirm the second starts after the first ends.
5. Open diagnostics and confirm every script shows the latest version.

### Playback and miniplayer transition checks

- While playing, open and dismiss the app switcher. Check playback recovery and repeat with a manually paused video.
- Select another app and return. Check background audio, remote pause and playback position.
- Minimize video A, then select video B from Home. Check normal player size, controls, title, description and related content. Repeat with rapid selections and a paused video.
- Reopen the same video from Home to check in-place expansion. The script harness covers silent cleanup and style restoration.

## 14. Watch skeleton & foreground pause-resume (device-confirmed 2026-12-23)

- **Watch skeleton loading screen** (`BrowserController.swift` `WatchLoadingCoverView`, `watch-router.js`): replaced the `.scaleAspectFill` full-screen thumbnail cover and bottom title label with a dark `#0F0F0F` watch-page skeleton (16:9 player box, title/meta bars, channel row, action pills, comments card, up-next cards, opacity pulse) held until the existing reveal gate confirms `ui` + playback. Removed the `anchor.textContent` fallback in `watch-router.js` so duration badges are never scraped into `openWatch` titles. Confirmed on device: no zoomed-in preview or duration badge while loading.
- **Foreground pause-then-resume infinite spinner** (`background.js` v0.5.5, `scripts/tests/background.test.mjs` §9i–9j): fixed `unexpected playing while user-paused -> pausing` when tapping Play on YouTube mobile (generic `<div>` not matching desktop `.ytp-play-button`). Broadened mobile play-control selectors, tracked `lastAutoPlayAt` inside `tryPlay()`, and added `isUserInitiatedPlay()` (rejecting only when `lastAutoPlayAt >= lastInteractionAt` within 1.5 s) to clear pause intent on foreground user-initiated `play` and `playing` events while preserving lock-screen/remote-pause protection. Confirmed on device.

## 15. Watch open speed & PiP lifecycle fixes (device-confirmed 2026-12-23)

- **Watch open delay (6.3 s → 807 ms)** (`watch-lifecycle.js`, `scripts/tests/watch-lifecycle.test.mjs` §9): on `m.youtube.com`, retained-page SPA navigation updated the URL and started playing without always dispatching `yt-navigate-finish` / `yt-page-data-updated`, leaving `route=- ui=-` until the 6.0 s native reveal cap. Started `scheduleReadiness(p, 110)` immediately inside `begin()`, emitted `route` in `checkReadiness(p)` once `routeVideoId() === p.id`, and woke `onRouteReadyForPending` when `handleMediaEvent()` confirms playback. Confirmed on device (`ready pM83nNxilQE in 807ms (browse-tap; route=362 ui=807 video=448 frame=-)`).
- **Opt-in PiP (no auto-PiP on swipe-up from fullscreen)** (`fullscreen.js`, `scripts/tests/fullscreen.test.mjs`): added `disallowPiP(video)` so `disablePictureInPicture` stays `true` by default and is only cleared when the user explicitly taps the PiP button (`fs.enterPiP()`). Re-disabled PiP on `markPiPEnded()` and exited unsolicited `picture-in-picture` entries instead of arming `pipWanted = true`. Confirmed on device.
- **PiP pause/resume & background handoff** (`native-audio.js`, `WebFallbackRemoteControl.swift`, `background.js`):
  - `native-audio.js` `onLeaveForeground()`: skipped audio-only handoff when the `<video>` is in Picture-in-Picture so it no longer pauses/mutes the PiP video.
  - `WebFallbackRemoteControl.swift` `install()`: added `isPiPActive()` check to skip upgrading `AVAudioSession` to `exclusive` while PiP is active, preventing the ~1 s pause when swiping up to Home / another app.
  - `background.js`: added `isInPiP(video)` helper; treated pauses inside PiP as user pauses (skipping `pause-net`), and cleared pause intent on `playing` while in PiP so tapping Play in the floating PiP window resumes cleanly.
  - Verified with `watch-lifecycle.test.mjs`, `fullscreen.test.mjs`, `background.test.mjs`, `native-audio.test.mjs`, and confirmed on device.


## 16. Play/pause intent (Stage 1, ✅ confirmed by the user 2026-12-24)

`background.js` v0.6.0, `watch-audio-gate.js`, `BackgroundPlaybackKeeper.swift`, `BrowserController.swift`.

| # | Steps | Expected |
| --- | --- | --- |
| 16.1 | While playing, tap the Autoplay toggle, wait 5 s, lock | Audio continues |
| 16.2 | Tap the video to show the controls, then swipe Home at once | Audio continues |
| 16.3 | Pause in the app, swipe Home at once | Stays paused |
| 16.4 | Pause, lock, press play on the lock screen, wait 10 s, open the app | Still playing |
| 16.5 | Play, leave and return 10 times, some within a second | Never left paused or silent |
| 16.6 | While playing in the background, trigger Siri or take a call, then end it | Resumes afterwards |
| 16.7 | On a slow connection, open a video that takes over 6 s | Has sound once it plays; Unmute works |

## 17. Audio ownership and handoff (Stage 2A, ✅ confirmed on device 2026-12-24)

`background.js` v0.6.1, `native-audio.js` v0.2.6-spike, `BackgroundPlaybackKeeper.swift`, `WebFallbackRemoteControl.swift`, `NativeAudioHandoff.swift`, `BrowserController.swift`. The Swift changes have no automated tests.

| # | Steps | Expected |
| --- | --- | --- |
| 17.1 | Play with headphones, lock, disconnect them, wait 10 s | Pauses and stays paused; nothing plays on the speaker |
| 17.2 | After 17.1, press play on the lock screen | Resumes on the speaker |
| 17.3 | With the app open, disconnect the headphones, press play, then lock | Pauses, then plays, then keeps playing when locked |
| 17.4 | Leave and return within a second, 10 times | Never left paused or silent |
| 17.5 | Start PiP, lock, wait 10 s, unlock and open the app, close PiP, lock again | Audio continues both times; lock-screen controls work |
| 17.6 | Close a video, open the same one again, lock | Audio continues; the closed video never plays |

## 18. Queue (Stage 2B, ✅ confirmed by the user 2026-12-24)

`QueueCoordinator.swift`, `QueueStore.swift`, `queue-bridge.js` v0.3.0, `background.js` v0.6.2, `native-audio.js` v0.2.7-spike, `watch-lifecycle.js` v0.2.0, `miniplayer.js` v0.7.6. The queue rules run on the Mac with `scripts/tests/queue/run.sh`; the watch-view and background-task changes have no automated tests.

| # | Steps | Expected |
| --- | --- | --- |
| 18.1 | Play a video in the miniplayer, add two from Home | Playback isn't interrupted; both play afterwards |
| 18.2 | Queue five videos, turn on shuffle, skip to near the end of each | Each plays once |
| 18.3 | Let a three-video queue run while locked, then in the miniplayer, then in PiP | The next video starts with sound; the view doesn't change |
| 18.4 | 18.3 with YouTube Autoplay on | The queue's video plays, not YouTube's |
| 18.5 | With a queue, open another video and let it end | The queue continues after it |
| 18.6 | Queue a private or deleted video between two others | It is skipped |
| 18.7 | One video, repeat on, in the miniplayer | It restarts in the miniplayer |
| 18.8 | Drag a row to the end, then force-quit and relaunch | It stays last; the order is restored |
| 18.9 | Tap the row that is playing | The panel closes; the video doesn't restart |

## 19. Lock-screen controls (Stage 3, ✅ confirmed by the user)

`NowPlayingCenter.swift`, `QueueCoordinator.swift`, `background.js` v0.7.0, `queue-bridge.js` v0.4.0 (build 43). The queue rules and script behaviour have harness cases; the lock screen itself has no automated tests.

Previous / next are Onlyu's once the app is in the background. In Picture-in-Picture, and in Control Center pulled over the open app, the controls are still WebKit's.

| # | Steps | Expected |
| --- | --- | --- |
| 19.1 | Play a video, lock | Title, channel, artwork; previous, play/pause and next buttons |
| 19.2 | Queue three videos, lock, press next twice | Each next video starts with sound and the lock screen updates |
| 19.3 | Within 3 s of a queued video starting, press previous | The video before it plays |
| 19.4 | More than 3 s in, press previous | The same video restarts |
| 19.5 | With no queue, press next | YouTube's up-next video plays |
| 19.6 | Pause on the lock screen, then press next | The next video plays |
| 19.7 | Turn YouTube Autoplay off, let a video end while locked, press play | It replays from the start |
| 19.8 | After 19.2, unlock and open the app | The new video is showing, still playing, and the queue position matches |
| 19.9 | Repeat 19.2 from the miniplayer | Stays in the miniplayer |

## 20. PiP from fullscreen and tab changes (Stage 4, build 44, ✅ confirmed by the user)

`fullscreen.js` v0.3.0, `background.js` v0.8.0, `native-audio.js` v0.2.8-spike. The script decisions have harness cases; the iOS behaviour they assume has no automated test.

| # | Steps | Expected |
| --- | --- | --- |
| 20.1 | Play in fullscreen, tap the system PiP button | A floating PiP window that keeps playing |
| 20.2 | Play in fullscreen, swipe up to Home | No PiP window stays; audio continues |
| 20.3 | As 20.2, then lock and use play/pause | Lock-screen controls work |
| 20.4 | Play inline (not fullscreen), swipe up to Home | No PiP window; audio continues |
| 20.5 | Pause in fullscreen, swipe up to Home | Stays paused, no PiP window |
| 20.6 | Open a video and tap another tab while it is still loading | The video shrinks into the miniplayer once ready and plays on the chosen tab |
| 20.7 | With a video playing full screen, tap another tab | Miniplayer straight away |
| 20.8 | Let a video end (Autoplay off), tap another tab | The video closes and the tab shows |

**Unexplained pauses.** A pause in PiP or fullscreen still counts as yours. Diagnostics now logs each one (`pause taken as the user's (…)`), and adds `…it may have been the system's` if an interruption or an app switch follows within 3 s. If playback stays paused when you didn't pause it, send those lines.

## 21. Full top row on the first tap (build 45, ✅ confirmed by the user 2026-12-24)

`fullscreen.js` v0.3.1. YouTube creates its controls overlay on the first tap (USERSCRIPTS.md §3.10).

| # | Steps | Expected |
| --- | --- | --- |
| 21.1 | Open a video, wait 5 s without touching it, tap once | Chevron, autoplay, CC, settings, PiP and play/pause all appear, then hide together |
| 21.2 | Repeat right after load, after switching videos, and while paused | Same full set on the first tap |
| 21.3 | Use each top-row button; try a video without captions | Each works; the other buttons still show |

## 22. Picture stuck after returning from another app (build 46, ✅ confirmed by the user 2026-12-24)

`background.js` v0.9.1 (USERSCRIPTS.md §2.1 item 7). Build 47 passes the check only when the picture keeps moving (two or more frames over 1 s of playback), because build 46 accepted a single frame; build 47 is not yet confirmed on the phone. The decisions have harness cases; the iOS behaviour they assume has no automated test. The user reported that build 46 worked on the phone; no Diagnostics log was reviewed, so which recovery step (if any) ran is not recorded.

Play a video, use another app and return, about 10 times.

| # | Steps | Expected |
| --- | --- | --- |
| 22.1 | Away for 5 s, 30 s and over 2 minutes | Picture moves within about 3 s; a normal return has no audio hiccup |
| 22.2 | Repeat inline, in the miniplayer and in fullscreen | Same |
| 22.3 | Use an app that plays sound while away | Same |
| 22.4 | Pause before leaving, or from the lock screen, then return | Stays paused |

After any freeze, wait 8 s and use **Copy diagnostics before closing the app** (logs are lost on restart). Then read the `background` lines:

- `picture stuck`, then `picture ok after return (recovered by …)`: cause confirmed and fixed.
- `picture ok` while the picture is visibly frozen: frame callbacks can't detect it. Refresh on every web-fallback return instead, at the cost of a brief audio hiccup.
- `picture stuck` that never recovers: the two recovery steps aren't enough; revisit with the log.

## 23. Pause on opening the settings menu (build 48, ✅ confirmed by the user 2026-12-24)

`fullscreen.js` v0.3.2, `background.js` v0.9.2 (USERSCRIPTS.md, "Watch audio gate and settings playback").

| # | Steps | Expected |
| --- | --- | --- |
| 23.1 | Open the cog about 10 times while playing, including just after load and after switching videos | Playback continues |
| 23.2 | Change quality and speed; close by tapping outside | Playback continues |
| 23.3 | Pause, then open the cog | Stays paused |
| 23.4 | With the sheet open: pause from Control Center, disconnect headphones, take a call | Does not restart by itself while the sheet is open |

The user reported that build 48 worked on the phone; no Diagnostics log was reviewed, and which rows were run is not recorded.

Check Diagnostics for `settings pause -> resuming`. If a pause sticks, the `skipped (…)` line says why.

## 24. Fullscreen stays paused after swiping down and back (build 49, ✅ confirmed by the user 2026-12-24)

`background.js` v0.9.3 (USERSCRIPTS.md §2.1). Play a video in fullscreen.

| # | Steps | Expected |
| --- | --- | --- |
| 24.1 | Pull down from the top and swipe back about 10 times, quickly and after 5 s | Keeps playing or resumes |
| 24.2 | Pause and play with the fullscreen buttons | Both work every time |
| 24.3 | Pause from Control Center, then return | Stays paused; Play works |
| 24.4 | Pause, then lock | Stays silent |
| 24.5 | Play, then lock | Audio continues |
| 24.6 | Leave fullscreen after each | No endless spinner |

Before closing the app, use **Copy diagnostics**. Expect `ms after going inactive -> the system's` and no `unexpected playing while user-paused` after pressing Play.

The user reported that build 49 worked great on the phone; no Diagnostics log was reviewed, and which rows were run is not recorded.

## 25. Pull to refresh on Home (build 50, ✅ confirmed by the user 2026-12-24)

| # | Steps | Expected |
| --- | --- | --- |
| 25.1 | Pull down at the top of Home | Spinner, new feed, spinner stops |
| 25.2 | Short pull, then let go | No refresh |
| 25.3 | Scroll down, then scroll up normally | No accidental refresh mid-feed |
| 25.4 | Refresh with a video in the miniplayer | Video and sound continue |
| 25.5 | Pull on Shorts, Subscriptions, You, search, and with a video menu open | No refresh |
| 25.6 | Switch to another tab and back to Home, then pull | Works again |
| 25.7 | Pull in airplane mode | Spinner stops; feed stays |
| 25.8 | Open a video after refreshing | Opens as usual |

In Diagnostics, each `home refresh started` line has a matching `home refresh ended` line.

The user reported that build 50 works great on the phone; no Diagnostics log was reviewed, and which rows were run is not recorded.

The feed reloads fully, so it may go blank briefly and the topic chip resets to "All". A bottom-tab tap in the first moments of a reload may be ignored.

## 26. Tap shows or hides the controls (build 51, ✅ confirmed by the user 2026-12-24)

`fullscreen.js` v0.3.3 (USERSCRIPTS.md §3.9). The iOS event order can only be checked on the phone.

| # | Steps | Expected |
| --- | --- | --- |
| 26.1 | Tap slowly, then quickly, about 10 times | Every tap switches; no flicker or bounce back |
| 26.2 | Tap between play and skip, and beside the time | Hides |
| 26.3 | Tap while paused | Hides and shows; video stays paused |
| 26.4 | Tap the centre while hidden | Shows; video does not pause |
| 26.5 | Play, skip, CC, cog, PiP, chevron, scrubber | All work; controls stay up |
| 26.6 | Double-tap left / right | Any YouTube seek still works |
| 26.7 | Swipe down from the video; scroll the page | No toggle |
| 26.8 | Leave it alone while playing | Hides after about 1.2 s |

In Diagnostics, a tap hide logs `playback controls hidden (video-tap)` and the timer logs `auto-hidden`.

## 27. No PiP icon off video pages (build 52, ✅ confirmed by the user 2026-12-24)

`fullscreen.js` v0.3.4 (USERSCRIPTS.md §3.9).

| # | Steps | Expected |
| --- | --- | --- |
| 27.1 | Visit Home, search, Subscriptions, You and several channel pages, scrolling past playing previews | No PiP icon |
| 27.2 | Open a video, then go to its channel | The icon goes within about 2 s |
| 27.3 | Open a video | PiP, chevron, autoplay, CC and settings appear and work |
| 27.4 | Shrink to the miniplayer and expand again | The icon is still on the video |
| 27.5 | Start PiP, then browse | The PiP window stays open |

## 28. Fullscreen Play after a pause made elsewhere (build 53, ✅ confirmed by the user 2026-12-24)

`background.js` v0.9.4 (USERSCRIPTS.md §2.1 item 8).

| # | Steps | Expected |
| --- | --- | --- |
| 28.1 | Pause inline, then enter fullscreen | Stays paused; Play works the first time |
| 28.2 | Pause and play repeatedly in fullscreen | Every press works |
| 28.3 | Pause from the lock screen, return to fullscreen | Stays paused; Play works |
| 28.4 | Pause in fullscreen, then lock | Stays silent |
| 28.5 | Play in fullscreen, then lock | Audio continues |
| 28.6 | Leave fullscreen after each | No endless spinner |

Copy Diagnostics before closing the app. Expect `fullscreen play cleared the recorded pause`, and no `unexpected playing while user-paused` after pressing Play. If Play still fails without that second line, there is another cause and the log is the next lead.

## 29. Drag the miniplayer to any corner (build 54)

`BrowserController` card drag; `miniplayer.js` v0.7.7 (USERSCRIPTS.md §6.0a).

| # | Steps | Expected |
| --- | --- | --- |
| 29.1 | While playing, drag and flick the card to all four corners | It springs into each; audio and picture continue |
| 29.2 | Flick very quickly, several times | The card never expands |
| 29.3 | Start a drag on Pause, then on Close | Neither is pressed |
| 29.4 | Tap, Pause/Play and Close in every corner | All work as before |
| 29.5 | Move the card to each top corner | It clears YouTube's header |
| 29.6 | Scroll the feed outside the card; scroll in fullscreen; edge-back | All work as before |
| 29.7 | Expand and collapse, let the next queued video start, switch tabs | The corner is kept |
| 29.8 | Rotate, including in the middle of a drag | The card sits in the chosen corner |
| 29.9 | Close the app completely and reopen, then open a video and shrink it | The corner is kept |

Diagnostics logs `miniplayer moved to <corner>` after each drag.

## 30. No audio pause when leaving the app (build 55, ✅ confirmed by the user 2026-12-24)

`background.js` v0.9.5; `BackgroundPauseGuard` (ARCHITECTURE.md §7).

| # | Steps | Expected |
| --- | --- | --- |
| 30.1 | Swipe home; switch apps by the switcher and by the bottom-edge swipe | No audible gap |
| 30.2 | The same from the miniplayer | No audible gap |
| 30.3 | Lock the screen for 2+ minutes | Audio continues |
| 30.4 | Lock-screen pause, play, seek, next | All work; pause sticks |
| 30.5 | Pause, then leave | Stays silent |
| 30.6 | Return after 10 s and after 5 min | Picture moves, in sync |
| 30.7 | Unplug headphones while away; take a call | Pauses; resumes after the call only |
| 30.8 | Let the queue move to the next video while away | It plays |
| 30.9 | Leave from fullscreen and from PiP | Same as before |
| 30.10 | Listen in the background for a while | Battery use and heat are normal |

Copy Diagnostics before closing the app. Expect `pause guard: installed`, then `armed` and `skipped WebKit's background pause` on each leave. The `audio gap` / `no gap` lines decide whether the audio session needs work: a gap that lines up with `audio interruption began` or `remote-control: installed` points there.

## 31. No fullscreen panel over the inline page (build 56, ✅ confirmed by the user 2026-12-25)

`fullscreen.js` v0.3.5 (USERSCRIPTS.md §3.11).

| # | Steps | Expected |
| --- | --- | --- |
| 31.1 | Fullscreen → PiP → back to the app, then tap the video | Normal controls only |
| 31.2 | Fullscreen → swipe home → return, then tap | Normal controls only |
| 31.3 | Fullscreen, exit normally, open another video, tap | Normal controls only |
| 31.4 | After each of the above, press the fullscreen button once | Fullscreen opens |
| 31.5 | Stay in fullscreen, then in PiP, for a while | Both stay open; no unexpected pause |

Copy Diagnostics after a pass. A `YouTube still thought it was fullscreen` line, with the lines before it, identifies what left the state stuck.

## 32. Audio continues when locking during PiP (build 57; shipped with 58)

`background.js` v0.9.6 (USERSCRIPTS.md §2, item 11).

| # | Steps | Expected |
| --- | --- | --- |
| 32.1 | Play in PiP and lock | Audio continues for 2+ minutes |
| 32.2 | Start PiP, return to the video page, lock | Audio continues |
| 32.3 | Play inline without ever using PiP, lock | Audio continues, no gap |
| 32.4 | Lock, wait a few seconds, pause from the lock screen | Stays paused; Play resumes |
| 32.5 | Pause in the PiP window, then lock | Stays silent |
| 32.6 | Pause PiP from Control Center over the open app, close it | Stays paused |

Copy Diagnostics after 32.2, before closing the app. Expect `PiP pause N ms after going inactive -> the system's` (or `after leaving`), `leaveForeground: playing=true` and `background-entry: play() resolved`. A very short dip is possible, because playback resumes after the pause. If `mode=` says PiP with no window visible, the stale PiP state is a separate bug. If `play()` is rejected or pauses repeat, iOS is refusing PiP playback while locked.

## 33. Lock and unlock without a break (build 58, ✅ confirmed by the user 2026-12-25)

`background.js` v0.9.7 (USERSCRIPTS.md §2, item 12; ARCHITECTURE.md §7). Use a video with a native player ready (`prepared=1` in the log).

| # | Steps | Expected |
| --- | --- | --- |
| 33.1 | Play inline, lock 5 s, unlock; repeat with 2+ minutes | No audible break either way; lock-screen controls stay |
| 33.2 | Lock right after pressing Play; lock and unlock quickly several times | Audio continues |
| 33.3 | The same from the miniplayer | As 33.1 |
| 33.4 | Lock-screen pause, play, seek, next; unlock after a pause | All work; the pause survives unlocking |
| 33.5 | Unplug headphones while locked; take a call; let the queue advance | Pauses; resumes after the call only; next video plays |
| 33.6 | Fullscreen and PiP | No worse than build 57 |

The user reported that build 58 seemed to work. Which rows of §32 and §33 were run is not recorded and no Diagnostics log was reviewed.

Copy Diagnostics before closing the app. Expect `pause guard: armed`, `skipped WebKit's background pause`, `web video keeps playing`, and `no gap leaving` / `no gap returning`; no `handoff yield` or `handoffReturn`. A gap next to `remote-control: installed` or `audio session restored` points to the audio session. Watch battery and heat.

## 34. Less repeated script work (build 59, ✅ passed on the phone 2026-12-25)

`adblock.js` v0.2.1, `fullscreen.js` v0.3.6, `miniplayer.js` v0.7.8, `ui-cleanup.js` v0.6.3. Nothing should look or behave differently.

| # | Steps | Expected |
| --- | --- | --- |
| 34.1 | Home: scroll far, pull to refresh, three-dot menu, switch tabs | As before; no ads; no thumbnail animates |
| 34.2 | Open a video (first one after launch, then another) | Both start with sound; full top row |
| 34.3 | Tap each top-row button on the first tap: chevron, autoplay, CC, settings, PiP | Each responds; the video's overlay does not appear instead |
| 34.4 | Rotate, open and close the settings menu, fullscreen and back, PiP and back | The top row stays complete and in place |
| 34.5 | Let the queue advance, or tap a related video, then use the top row | Buttons present and working |
| 34.6 | Miniplayer: drag, pause, scroll Home, switch tabs, expand, close; open another video | Card stays visible and in place; next video plays with sound |

## 35. Covered pages rest (build 60, ✅ passed on the phone 2026-12-25)

`page-idle.js` v0.1.0 (USERSCRIPTS.md §10). Nothing should look or behave differently.

| # | Steps | Expected |
| --- | --- | --- |
| 35.1 | Watch full screen, then switch to Home / Subscriptions from the tab bar | Card appears; the tab bar shows the right tab; scrolling and the three-dot menu work |
| 35.2 | Close a video, then open another; repeat a few times, including the first open after launch | Plays with sound; full top row on the first tap |
| 35.3 | Edge-swipe back from a video, wait a minute, open a video | As 35.2 |
| 35.4 | Miniplayer: drag, pause, expand, close; open another video | Plays with sound |
| 35.5 | Let the queue advance with the app open, locked, and from the miniplayer | Next video plays; buttons present after unlocking |
| 35.6 | Lock and unlock inline, from full screen and in PiP | No break; top row and chevron present after returning |
| 35.7 | Pull Control Center or Notification Center over a playing video and close it | Buttons still work |
| 35.8 | Lock-screen next, previous, pause and seek | All work |

Diagnostics shows `page-idle: idle` / `awake` as screens change, and `no gap leaving` / `no gap returning` still appear.

## 36. Lock-screen refresh slows when nothing happens (build 61, ✅ passed on the phone 2026-12-25)

`WebFallbackRemoteControl` (ARCHITECTURE.md, `WebFallbackRemoteControl`). If lock-screen controls, artwork or progress misbehave, revert this build alone.

| # | Steps | Expected |
| --- | --- | --- |
| 36.1 | Play, lock, leave it 20+ minutes | Audio, title, artwork and progress stay right |
| 36.2 | Then pause, play, seek, next, previous from the lock screen | Each works on the first press; the display updates at once |
| 36.3 | Leave it paused for several minutes, then press Play | Resumes |
| 36.4 | Let the queue or autoplay advance while locked | Next video plays; title and artwork follow within about 2 s |
| 36.5 | After several quiet minutes, disconnect headphones | Pauses and stays paused |
| 36.6 | Take a phone call, then end it | Playback and controls come back |

Copy Diagnostics before closing the app. Expect `remote-control: refresh every 2 s` after 30 quiet seconds and `every 0.5 s` after a command or interruption. A line that never appears, or `0.5 s` repeating with nothing happening, means the slowdown is not working.

## 37. First video after launch opens complete (build 62)

A watch page where only the player started is reloaded once behind the loading screen. The stall is intermittent: the script harness proves the detection, only phone use proves the recovery.

| # | Steps | Expected |
| --- | --- | --- |
| 37.1 | Force-quit, open, tap a video at once. Repeat 10 times, tapping 0 to 5 s after launch | Loading screen stays until the full page shows; controls work on the first tap |
| 37.2 | Wait 5 s after launch, then open a video | As fast as before (`route via retained watch page`) |
| 37.3 | Open a resume link (`&t=`) | Starts at that time, with sound |
| 37.4 | Queue advance, miniplayer, lock and unlock | Unchanged |

If a stall happens, Diagnostics shows `boot stalled: …`, `page boot stalled; reloading`, a second `document load`, then `ready …`. Copy that log before closing the app: it is the evidence for the underlying cause.

## 38. HLS native playback test (build 64, played once; checks pending)

**Build 63 result: refused** ("Sign in to confirm you're not a bot", three times), while the same
request worked from the Mac. Build 64 removes the alternate-client audio requests seen just before it
(cause not proven).

**Build 64 result: played.** YouTube answered OK, first frame 2.64 s after the tap, 720p within about
2 s of playback, no stalls or dropped frames. One video, about 2 seconds of log, on Wi-Fi: this shows
it can work, not that it is dependable, nor that the removed requests caused the refusal (it was a
different video). The `alt client=` and web-player lock checks planned for this build have no
recorded result.

**Still open (build 64, over about 3 days).** Run each once; don't repeat a refused one. Copy
Diagnostics after each session, before closing the app.

| # | Check | Pass |
| --- | --- | --- |
| 38.a | The video refused in build 63 | Plays |
| 38.b | A music video, one over an hour, a 4K video | Start in about 3 s, reach 720p or better |
| 38.c | Let one play for 10 minutes or more | No stalls or errors |
| 38.d | Lock for 2 minutes, unlock | Audio continues, picture returns |
| 38.e | Two or three videos on cellular | Play |
| 38.f | Two or three videos on two later days | Play |
| 38.g | Open a video, check Diagnostics | No `alt client=` lines; `native-audio` v0.2.10-spike |
| 38.h | Web player: lock and unlock from inline, fullscreen and PiP | Audio continues; a short gap is possible from fullscreen or PiP |

**Stop rule:** a bot check or 403 on an ordinary video is the final no-go: keep the web player and
remove the test code.

Install with `ONLYU_NATIVE_VIDEO_SPIKE=1 ONLYU_LAUNCH=0 scripts/run-device.sh`, then open Onlyu from
the home screen; the test is compiled in. A later install without the variable removes it.

Open a video, three-finger double tap, **Test H: HLS (native)**, then close the sheet. Stop it with
**Stop native / restore web**, or open another video. The test ends by itself after 15 minutes.
It has no lock-screen controls, and starts at the beginning of the video.

A live stream or other refused video logs `hls response … hls=0` or a status other than `OK`, and the
web player is untouched.

## 39. Optional native player (build 65)

Install with `ONLYU_LAUNCH=0 scripts/run-device.sh`, then open Onlyu from the home screen. The
button is in the video's top row, right of the minimise chevron. While Apple's player shows, the
chevron is covered: use a tab or **Web player** to leave it.

**Seen in the iOS 27.3 simulator (signed out):** the button, switching both ways with the position
kept, scrolling with the page, fullscreen and back, a tab change to the miniplayer, and the refusal
message (forced by a temporary edit). Lock, PiP, AirPlay, calls, headphones, queue advance and a real
refusal were not tried there.

| # | Check | Pass |
| --- | --- | --- |
| 39.a | Switch to native and back | Position kept both ways |
| 39.b | Lock for 2 minutes, use the lock screen controls, unlock | Audio continues; controls work; picture returns |
| 39.c | PiP, AirPlay, unplug headphones, take a call | PiP and AirPlay work; unplugging stays paused; playback resumes after the call |
| 39.d | Queue: let a video end on screen, then one while locked | The next video plays in the web player |
| 39.e | Tab change, tap a related video | Tab change goes to the miniplayer; a related video plays in the web player |
| 39.f | An age-restricted video | A message shows; the web player is unaffected |
| 39.g | Web playback, lock and PiP without touching the button | As before |
| 39.h | A few videos on cellular, and on two later days | Play |

**Stop rule:** as in §38. Copy Diagnostics (`native-player` lines) before closing the app.

**Phone result (build 65, 2026-12-25):** reported as working great: the native player, background
play and lock screen background play. No Diagnostics log was reviewed. Which rows were run beyond
that was not reported, so queue advance, PiP, AirPlay, headphones, calls, the refusal message,
cellular and later days (39.c–39.h) are still open. This does not close §38.

## 40. Native player controls, YouTube style (build 66)

Stage 1 of the native-player plan (PLAN.md). Start it with the same button as §39. The "Web player"
capsule is gone: it is now **Use web player** in settings.

**Seen in the iOS 27.3 simulator:** inline and upright full screen with their controls, chapters on
the scrubber, settings and the quality list, scrubbing, and the chevron to the miniplayer with the
position kept. Lock, PiP, AirPlay, calls, headphones, captions, autoplay, next/previous, landscape,
double tap, hold and preview thumbnails were not tried there.

| # | Check | Pass |
| --- | --- | --- |
| 40.a | Tap, double tap left and right (several times), hold | Controls toggle; ±10 s adds up; 2x while held |
| 40.b | Drag the red bar; tap the chapter pill and the time | Preview shows; the page doesn't scroll; chapters jump; time remaining shows |
| 40.c | CC, then settings: quality, speed, audio track, loop, lock controls, Use web player | Each applies; playback isn't interrupted by quality |
| 40.d | Swipe up, turn the phone, swipe down | Full screen upright, landscape, back inline; no restart |
| 40.e | PiP button; leave the app while playing; return | PiP starts both ways; returning shows the watch view |
| 40.f | Lock while playing, and while in PiP | Audio continues as in build 65 |
| 40.g | Next, previous, and let a video end with autoplay on and off | Next opens in the web player; a countdown shows with autoplay on |
| 40.h | AirPlay, headphones unplugged, a call | As in §39 |

**Phone result (build 66, 2026-12-25):** reported as looking great. Which rows were run was not
reported and no Diagnostics log was reviewed, so 40.a–40.h are still open.

## 41. Native full screen: title, actions and zoom (build 67)

Stage 2 of the native-player plan (PLAN.md). Start the native player, then swipe up.

**Seen in the iOS 27.3 simulator:** the upright layout with title, counts and next thumbnail;
Comments and More leaving full screen and opening the page's panel; the landscape layout; a pinch
filling the screen; upright again afterwards. Like, dislike and Save were **not** pressed, since
they change the signed-in account.

| # | Check | Pass |
| --- | --- | --- |
| 41.a | Like, then unlike; dislike | Icon fills and clears; the page and the YouTube app agree |
| 41.b | Comments, More | Full screen closes and the panel opens; video keeps playing |
| 41.c | Save | The page saves the video or shows its playlist choices; check where it went |
| 41.d | Next thumbnail, with and without a queue | Shows and plays what comes next |
| 41.e | Turn the phone; spread and pinch; turn back | Fills and fits; upright is never cropped |
| 41.f | Chevron, collapse button, swipe down | Each leaves full screen without restarting |

**Phone result (build 67, 2026-12-25):** reported as "everything looks good". Which rows were run was
not reported and no Diagnostics log was reviewed, so 41.a–41.f are still open.

## 42. Native player by default (build 68)

Stage 3 of the native-player plan (PLAN.md). Open videos as usual. Settings (the gear) has
**Always use native player**.

**Seen in the iOS 27.3 simulator (signed out):** a tapped video starting natively; the chevron to a
native miniplayer; dragging it; tap to expand; next and end-of-video autoplay staying native; a tab
change keeping the card; closing it; **Use web player** staying on the web, with sound (a mute badge
there on the first try was fixed). Not tried: queue, background and lock screen, PiP, the 5 s
countdown on screen, live videos, a refusal from YouTube, a failed next video, the setting off.

| # | Check | Pass |
| --- | --- | --- |
| 42.a | Open several videos from Home, search and a playlist | Native each time; no double audio; resumes where YouTube had it |
| 42.b | Chevron, drag, tap, close; change tab while playing | Card plays, pauses, moves, expands, closes |
| 42.c | Queue 3 videos and let them advance; also with the screen locked | Each starts natively; lock screen shows the right title |
| 42.d | Lock screen next and previous | Changes video without unlocking |
| 42.e | PiP through the end of a video with autoplay or a queue | The next one plays in the same window |
| 42.f | A live stream and a Short | Web player |
| 42.g | Use web player; turn Always use native player off and open a video | Web player, with sound |
| 42.h | Over a few days | No bot check; if one appears, copy the `native-player` lines |

**Phone result (build 68, 2026-12-25):** reported as "that worked great". Which rows were run was
not reported and no Diagnostics log was reviewed, so 42.a–42.h are still open.

## 43. Auto-generated captions (build 69)

Stage 4 of the native-player plan. The captions button (or the gear's Captions row) offers the
automatic track when a video has one.

**Seen in the iOS 27.3 simulator (signed out, English):** the page loading the text while its video
was paused; turning captions on; lines following the video; the choice carrying to the next video;
full screen with and without controls; turning them off. Not tried: a video with its own captions
as well, another language, seeking far, speed changes, the miniplayer, PiP.

| # | Check | Pass |
| --- | --- | --- |
| 43.a | Turn captions on for a video with only automatic ones | Lines match the speech, also after seeking and at 2x |
| 43.b | Open the next video | Captions come on by themselves |
| 43.c | Turn them off; open another video | Stay off |
| 43.d | A video with its own captions | Those are offered first; the automatic track is last |
| 43.e | Use web player afterwards | The web player's caption setting is as it was before |

The miniplayer, PiP and AirPlay show no automatic captions.

## 44. Swipe down on the title opens our full screen (build 70)

With the native player showing, the pull-down on the title opened iOS's full screen on the paused
web video (a frozen picture). It now does what the expand button does.

**Phone (2026-12-25):** reported as working. Which rows below were run is not recorded, and no
Diagnostics log was reviewed.

**Seen in the iOS 27.3 simulator:** the fault on build 69 (`webkitEnterFullscreen requested …
paused=true`); on build 70 the swipe opening our full screen, paused and playing; a normal page
after collapsing, and the swipe working again; scrolling, the expand button and swipe up on the
video; with the web player, the swipe opening iOS's player, which played. YouTube only reacted to
the swipe after the web player had been used on that video (Use web player, then the native
button), not on one the native player started by itself; why is not known.

| # | Check | Pass |
| --- | --- | --- |
| 44.a | Swipe down on the title while playing | Our full screen; keeps playing |
| 44.b | The same while paused | Our full screen, still paused; Play works |
| 44.c | Collapse | Normal page, nothing over the title; the swipe works again |
| 44.d | Scroll, expand button, swipe up on the video | As before |
| 44.e | Use web player, then swipe down | iOS's player, and it plays |

## 45. The web player only by choice (build 71)

The alert checks here are replaced by §48 (build 74).

When the native player fails, playback stops and an alert offers **Use Web Player**, **Try Again** and
**Close Video**. Nothing switches to the web player by itself, except with **Always use native player**
off.

To force a failure in a Debug build, start the app with `ONLYU_NATIVE_FAIL=start` (every start),
`play` (8 s after a start) or `next` (the next video in the same player). A Try Again isn't failed.
In the simulator: `SIMCTL_CHILD_ONLYU_NATIVE_FAIL=start xcrun simctl launch booted com.knath88.onlyu`.

Seen in the iOS 27.3 simulator (signed out): 45.a to 45.e with all three failures between them, not
every button in every layout; the alert on return after a failure in the background; a start finished
off screen; the queue advancing natively; gear > Use web player; 45.k. With the web player, YouTube's
page can start muted with its own "Tap to unmute"; build 70 does the same. Not tried there: a live
stream (45.f), a page process crash, a real lock, PiP and the lock screen controls.

| # | Check | Pass |
| --- | --- | --- |
| 45.a | Force each failure | Alert with a reason; no web sound or picture before a choice |
| 45.b | Use Web Player | Plays with sound from where native stopped; the next video is native |
| 45.c | Try Again | Native, from the same position |
| 45.d | Close Video | Closes; the next one opened is native |
| 45.e | The same in the miniplayer and in full screen | Same |
| 45.f | A live stream | Alert without Try Again; the web player plays it |
| 45.g | Next video fails with the phone locked | Silent; the alert is there on return |
| 45.h | Choose the web player, queue a video, lock before it ends | The next one is tried natively; if iOS refuses, the alert on return |
| 45.i | Lock right after opening a video | Native starts, or the alert on return |
| 45.j | PiP, lock screen controls, queue, gear > Use web player | As before |
| 45.k | Always use native player off | Web player, no alerts |

**Phone result (build 71, 2026-12-25):** reported as working great. Which rows were run was not
reported and no Diagnostics log was reviewed, so 45.f to 45.j are still open on the phone.

## 46. No inline thumbnail previews (build 72)

- [ ] Home, search, Subscriptions and channel pages stay still when you pause on a video.
- [ ] The same after scrolling far enough to load more.
- [ ] Tapping a thumbnail opens the video in the native player.
- [ ] The three-dot menu (add to queue) works.
- [ ] Shorts play, and the miniplayer works.
- [ ] Diagnostics (three-finger double tap) shows `removed inline preview data`, and no new ad counts from previews.

Seen in the iOS simulator (signed out): Home and search stayed still when paused after a short scroll,
the log showed `removed inline preview data`, a tapped video started in the native player, the
miniplayer worked and a Short opened. Not tried there: Subscriptions, channel pages, loading much
further, the three-dot menu.

**Phone result (build 72, 2026-12-25):** reported as looking great. Which rows were run was not
reported and no Diagnostics log was reviewed, so the boxes above stay unticked.

## 47. Logging for bot blocks (build 73)

Logging only: requests, retries and the choice of player are unchanged.

- [ ] Play a video, open Diagnostics: **Native requests** shows it with the network, address type and result.
- [ ] Relaunch: the earlier requests are still listed.
- [ ] Copy diagnostics shows date, time zone, `phone` or `simulator`, the network and the setting.
- [ ] Switch Wi-Fi off and on: `network changed` lines appear.
- [ ] A forced failure (`ONLYU_NATIVE_FAIL=start`) adds no request.

On the next bot block on Wi-Fi:

1. Copy diagnostics on the phone.
2. Play the same video in the simulator with the Mac on the same Wi-Fi, and copy that.
3. Switch the phone to cellular, tap Try Again, and copy again.

| What the logs show | Points to |
| --- | --- |
| Phone blocked on IPv6, simulator fine with a different address tag | The phone's own address is flagged |
| Both blocked on the same Wi-Fi | The whole home connection is flagged |
| Blocks follow many requests in 10 minutes | Request rate |
| `vpn=1` or a proxy only on the phone | The VPN or proxy |
| Same network and similar counts, mixed results | Not the network alone; look at videos and timing |

The tag is `network/address`: the same first half means the same IPv6 network. An IPv6 address can
change over a day, so compare logs taken close together. IPv4 has no tag. Repeated Try Again adds
requests and may make a block worse.

Seen in the iOS simulator: a played video was recorded (`ok`, Wi-Fi, IPv4, `h2`) and was still there
after a relaunch, and a forced failure added nothing. The simulator can't do the three-finger tap, so
the Diagnostics sheet and Copy diagnostics weren't checked there. That request went over IPv4, so the
simulator may have no address tag to compare with the phone's.

**Phone result (build 73, 2026-12-25):** installed, and the changes were reported as looking great for
now. Which rows were run was not reported and no Diagnostics log was reviewed, so the boxes above stay
unticked and no bot block has been explained yet.

## 48. Native first, then web with a notice (build 74)

When the native player doesn't work, the web player takes over by itself and a message says so for
about 4 s. There is no alert. The next video tries native again.

To force a failure in a Debug build, start the app with `ONLYU_NATIVE_FAIL=start` (every start),
`play` (8 s after a start), `next` (the next video in the same player) or `block` (every request is
answered like a bot check) or `slow` (a stream that never gets ready). In the simulator:
`SIMCTL_CHILD_ONLYU_NATIVE_FAIL=block xcrun simctl launch booted com.knath88.onlyu`.

| # | Check (VPN off) | Pass |
| --- | --- | --- |
| 48.a | A video YouTube blocks | Plays in the web player with sound; "YouTube blocked the native player…"; no alert |
| 48.b | The next video | Tries native again |
| 48.c | A stream that stops midway | Web carries on from the same spot |
| 48.d | The same in the miniplayer and in full screen | Same |
| 48.e | A live stream | "Live videos play in the web player." |
| 48.f | After a fallback: queue, lock screen controls, PiP | Work |
| 48.g | Lock the phone before a queued video is blocked | Stops; on return the web player is ready at the spot, paused, with the message |
| 48.h | Native button on a video that fell back | One new native try |
| 48.i | VoiceOver on | The message is read |
| 48.j | Always use native player off | Web player; no native request |

Seen in the iOS 27.3 simulator (signed out) with forced failures: `block` and `start` (web plays, its
message, the next video asks natively again), `play` (web carries on at 8 s), `next` from full screen
and in the miniplayer, and `play` in the background (paused at the spot on return, with the message;
Play works). Sound can't be checked there. Not tried there: a live stream, a real lock, PiP, lock
screen controls, VoiceOver, the setting off.

**Phone result (build 74, 2026-12-25):** reported as working great. Which rows were run was not
reported. A Diagnostics log reviewed afterwards shows 48.a: a blocked video went to the web player and
started. A log can't show the sound or the message on screen.

## 49. Lock screen controls on the next video (build 75)

**Bug:** with the phone locked, the next video played but the lock screen had no controls.
**Likely cause, from the code (no log yet):** the native player claimed the lock screen only for the
first video, and WebKit can reset the audio session or remove the buttons while the page loads another.

| # | With the phone locked | Expected |
|---|---|---|
| 49.a | Queue 3 videos and let them advance | Controls stay, right title; pause, play and seek work |
| 49.b | No queue: let autoplay open the next video | Same |
| 49.c | Press next on the lock screen | Same |
| 49.d | Pause the new video from the lock screen, wait a minute, press play | Plays |

Copy diagnostics before closing the app. `lock screen reclaim (…)` lines show the audio session as it
was found: `live=mixable` means it had been lost. If it reads `live=exclusive` and the controls still
vanish, the cause is something else.

**Phone result (build 75, 2026-12-26):** the controls stay on the next video. Which rows were run was
not reported, and no Diagnostics log was reviewed, so the lost audio session is not confirmed as the cause.

## 50. Home loading skeleton (build 76)

Replaces the spinner in §25; the other §25 rows still apply.

| # | Steps | Expected |
|---|---|---|
| 50.a | Open the app | Skeleton, then the feed; no blank page between |
| 50.b | Pull down on Home, slowly | No spinner at the top; the skeleton fades in, then a new feed |
| 50.c | Short pull, then let go | No refresh, no skeleton |
| 50.d | Refresh with the miniplayer open | It stays above the skeleton and keeps playing |
| 50.e | Tap another tab during a refresh | The skeleton goes away (the tap may be ignored, as in §25) |
| 50.f | Pull in airplane mode | The skeleton goes away; the feed stays |
| 50.g | Signed out with an empty Home | The skeleton goes away about 3 s after the page loads |

In Diagnostics, each `home launch started` or `home refresh started` line has a matching `ended (…)` line.

Seen in the iOS 27.3 simulator (signed out): 50.a to 50.e. In 50.e the tap was ignored. Not tried there:
50.f, 50.g, VoiceOver, Reduce Motion.

## 51. Native videos in YouTube's history (build 77)

Signed in, with watch history on in the account.

| # | Steps | Expected |
|---|---|---|
| 51.a | Watch about 1 minute, close | In History; the YouTube app resumes near that point |
| 51.b | Skip ahead, watch 15 s, close | Progress is at the later position |
| 51.c | Watch to the end | The red bar is full |
| 51.d | Let autoplay or the queue play a second video | Both appear |
| 51.e | Lock for 2 minutes, return, close | Progress includes the locked time |
| 51.f | Reopen a part-watched video | Native starts where you left off |
| 51.g | Settings, "Use web player", watch on, close | Progress carries on; one History entry |

In Diagnostics, `history: watchtime http=204` is a report YouTube accepted; that alone doesn't prove it is in
History. For 51.e, no such lines while locked means the page slept, and they follow on return.

Seen in the iOS 27.3 simulator (signed out): reports at about 10, 20 and 30 s with the right stretches, a skip left
out, a last report on closing and on changing video, the web player's late report corrected, all answered 204.
Signed out, whether History shows them can't be checked. Not tried there: lock, 51.c, 51.g, a failed request.

**Phone result (build 77, 2026-12-26):** the user reported it worked great. Which rows were run was not reported,
and no Diagnostics log was reviewed.

## 52. Status bar blur (build 78)

iOS 26 or later. Before that there is no blur, only the matching color.

| # | Steps | Expected |
|---|---|---|
| 52.a | Open Home | Status bar, header and topic chips are one color, no seam |
| 52.b | Scroll down | The header slides away; the feed runs up behind the clock, blurred, fading out just below it |
| 52.c | Scroll up a little | The solid header returns, with no feed showing above it |
| 52.d | Tap the status bar while scrolled | Back to the top, first video fully visible |
| 52.e | Pull to refresh | The skeleton and the new feed start below the status bar |
| 52.f | Open search | The status bar area matches the lighter search header |
| 52.g | Open, minimise, expand and close a video | Black above the full-screen video; the feed never shows there |
| 52.h | Open Shorts | Black up to the top |
| 52.i | Turn the phone sideways and back while scrolled | The blur goes and comes back |
| 52.j | Scroll fast through a long feed | Smooth |
| 52.k | Subscriptions, You, a playlist, Google sign-in | Nothing hidden under the status bar |

Seen in the iOS 27.3 simulator (signed out): 52.a to 52.i, and a channel page. Not tried there: 52.j, 52.k.

**Phone result (build 79, which includes this, 2026-12-26):** the user reported it worked great. Which rows were run was not reported,
and no Diagnostics log was reviewed.

## 53. Leaving Shorts with the tab bar (build 79)

YouTube's Shorts page has no bottom bar of its own, so the app's tabs did nothing there.

| # | Steps | Expected |
|---|---|---|
| 53.a | Open Shorts, tap Home | Home opens; the Short's sound stops |
| 53.b | Swipe through a few Shorts, tap Home | Same |
| 53.c | From Shorts, tap Subscriptions, then You | Each opens |
| 53.d | Tap Shorts while on Shorts | Nothing changes |
| 53.e | With the miniplayer open, go to Shorts and back Home | The miniplayer stays |

Seen in the iOS 27.3 simulator (signed out): 53.a, 53.b and 53.d. For 53.c, You opened, and Subscriptions opened but
was empty, as it also was from Home. Not tried there: 53.e.

**Phone result (build 79, 2026-12-26):** the user reported it worked great. Which rows were run was not reported,
and no Diagnostics log was reviewed.

## 54. Native 4K tests (builds 80 to 82, test build only)

**Since build 83** Tests C and D are gone: 1440p and 2160p are in the quality menu (§55). Test V is still in test builds.

Install with `ONLYU_NATIVE_VIDEO_SPIKE=1 ONLYU_LAUNCH=0 scripts/run-device.sh`, open Onlyu from the home screen,
then three-finger double tap for Diagnostics. A later install without the variable removes the tests. Start with
the phone cool and off the charger. Copy diagnostics after each test, before closing the app.

**Test D (build 82; 81 always ended in `-11848`)** plays the open video in 1440p or 2160p in the native player.
Open a 4K video in the native player, let it play, start the test and close the sheet. The picture changes over after a few seconds.

| # | Steps | Go |
|---|---|---|
| 54.g | `n-r3ShtkYCw`: watch to the end | `highres-play` lines: `4K`, 3840x2026, `dropped=` under 0.5%, `stalls=0`, sound in sync |
| 54.h | Seek far ahead, then back | Plays on within about 5 s, still in sync |
| 54.i | Full screen, miniplayer, back | Picture stays 4K |
| 54.j | Lock, or leave the app | Sound goes on; `normal stream at …` in the log |
| 54.k | A 4K HDR video | Bright HDR picture, or a clean return to 1080p with `RESULT ended (…)` |
| 54.l | A 4K video for 10 min | `lowest=` above 0, no SERIOUS thermal, `reloads=0` |

**Test V** plays synthetic VP9 in AVPlayer. Close any video first. The numbers show at the bottom.

| # | Steps | Go |
|---|---|---|
| 54.a | Test V, all sizes (15 min); just watch | 2160p30 and 1440p60: `RESULT finished`, under 0.5% dropped, 0 stalls, looks smooth |
| 54.b | Same run, 2160p60 | Same; if not, native is limited to the sizes that pass |
| 54.c | Test V, 2160p30 only: tap PiP, go Home, return | Picture keeps moving. The clips have no sound, so locking stops them |

**Test C** copies the web player's data and throws it away. Open a 4K video (`n-r3ShtkYCw`), start the test, close
the sheet; it takes 12 minutes. The web player takes over by itself. If the log says the page has no quality
function, pick 2160p in the web player's own menu within 20 s.

| # | Steps | Go |
|---|---|---|
| 54.d | Leave it playing | `copy` lines: 2160p, `ahead` 15 s or more, `lost=0.0MB`, no SERIOUS thermal |
| 54.e | From about minute 4: full screen for 1 min, then the miniplayer for 1 min, then lock for 1 min | `got=` stays above 0 in each (`view=`, `app=`) |
| 54.f | While it runs | The video looks and sounds as usual |

`track` lines show the codec. No track lines while the video plays means
YouTube's player works in a place the script can't reach (`src=`, `workers=`).

Normal builds gain one line when a native video ends or closes: `playback size=… dropped=… stalls=…`.

Mac checks: `scripts/tests/vp9/run.sh` (the clips and the server) and `scripts/tests/remux/run.sh` (WebM to fMP4,
with the exact frame checked after seeks).

**Seen in the iOS 27.3 simulator (signed out):** Test C, shortened: `n-r3ShtkYCw` at 3840x2026 VP9 in WebM, 90 MB copied with none lost, at most 12 ms per piece, the page 15 to 21 s ahead. Paused, it didn't
load further ahead. Audio was Opus. Test V's screen and result line worked with an H.264 stand-in; the simulator
has no VP9 decoder (`-11848`). It says nothing about heat, the phone's decoder, or the locked phone.

In the simulator the tests start from launch variables: `ONLYU_HIGHRES_TEST` (`play:<video id>`, `copy:<video id>` or
`clips:1440p60`) and `ONLYU_HIGHRES_SECONDS`.

**Phone result (build 82, 2026-12-26):** Test D ran for 32 s at 3840x2026 (24 fps): `dropped=0 stalls=0`, `lowest=26s`,
thermal nominal. Full screen and the miniplayer (54.i) and leaving the app (54.j, back in 0.42 s) worked, and the user
said it seems to play fine. 54.g was not watched to the end. Not run: 54.h, 54.k, 54.l.

## 55. 1440p and 2160p in the quality menu (build 83)

A normal build: `ONLYU_LAUNCH=0 scripts/run-device.sh`. Use headphones and `n-r3ShtkYCw`. Copy diagnostics at the end:
`stream at …s without a break: offset=…ms` is a hidden switch, `stream at …s after …s` a direct one, which is only right
when paused.

| # | Steps | Go |
|---|---|---|
| 55.a | Settings, Quality, 2160p while it plays | No pause, no black flash |
| 55.b | Lock for 10 s, unlock | No pause either way; still 2160p |
| 55.c | Lock for 2 min, unlock | No pause on lock, about 30 s later, on unlock, or when 2160p returns a few seconds after |
| 55.d | Lock and unlock five times quickly | No pause, no doubled sound |
| 55.e | Locked: pause, wait a minute, play; then next video | Plays on; 2160p again after unlock |
| 55.f | Go Home (Picture in Picture), wait a minute, return | Picture and sound carry on |
| 55.g | Open another 4K video | 2160p by itself after a few seconds |
| 55.h | Seek far; 1.5x speed | Plays on within about 5 s |
| 55.i | Captions on; AirPlay to a TV | Up to 1080p; captions show a message |
| 55.j | Quality Auto, then open another video | Stays in the normal stream |
| 55.k | A 4K60 video for 10 min | `dropped=` under 0.5%, `stalls=0`, no SERIOUS thermal |

**Device feedback (2026-12-26):** the user reported that everything looks good. No log was reviewed, and which rows were run
was not recorded, so the rows stay open.

Mac: `scripts/tests/switch/run.sh` and `scripts/tests/remux/run.sh`, one at a time: both go by the clock.

In the simulator, which has no VP9 decoder, a test build started with `ONLYU_HIGHRES_TEST=play:<video id>` and
`ONLYU_HIGHRES_SWAP=same` moves to a second copy of the normal stream instead; `ONLYU_HIGHRES_SWAP=1` shows the failure.

**Seen in the iOS 27.3 simulator (2026-12-26, signed out, second copy of the normal stream in place of VP9):** every
switch while playing logged `offset=0ms`. The remembered 1440p started by itself at 3 s; 1440p to 2160p, Auto (which clears
the pick and the temporary files) and a seek from 1:00 to about 2:15 worked. Off screen it played on for 40 s and moved to
the normal stream with 18 s left; back in the app it moved up again about 4 s later. Left while paused, it went back and up
again, still paused. Not seen: the message after a failure, captions, the next video. Two of five starts met YouTube's bot
check and played in the web player.

## 56. `BrowserController` split up (2026-12-26, still build 83)

A refactor of the Swift side with no new features (PLAN.md, "Splitting `BrowserController`"). The phone checks cover what the
simulator can't show:

| # | Steps | Go |
|---|---|---|
| 56.a | Lock and unlock while a video plays | No pause |
| 56.b | Next video from the lock screen | Plays, with its title |
| 56.c | Picture in Picture, then back to the app | Picture and sound carry on |
| 56.d | A live video | Plays in the web player, with a message |
| 56.e | Settings, Quality, 2160p | As §55 |

**Seen in the iOS 27.3 simulator (signed in):** the launch log was the same line for line before and after. Pull to refresh,
native playback, dragging the card to all four corners, expanding it, Subscriptions and Home with a video open, closing, and
reopening inside the retained page worked. The prewarm timed out after 10 s, in the code from before the refactor too, so
opening a video from a finished prewarm was not seen. The user then said the changes look good; no phone result is recorded.

Mac: `scripts/tests/browser/run.sh`, also part of `scripts/test-scripts.sh`.

## 57. Prewarm reaches ready (build 84, `watch-lifecycle.js` 0.3.1, 2026-12-26)

The hidden page now counts YouTube's `state-navigateend` as proof that its router works. Before, every prewarm timed out.

| # | Steps on the phone | Go |
|---|---|---|
| 57.a | Launch, wait 5 s, open Diagnostics | `Watch prewarm: ready`, `prewarm ready in Nms` |
| 57.b | Then open the first video | `prewarm=ready`, `route via retained watch page`, no `document load`; it plays with sound |
| 57.c | Launch and tap a video at once | It opens normally |

**Seen in the iOS 27.3 simulator (signed in):** every launch left to finish was ready in 1.7 to 2.9 s. First videos opened
inside the prewarmed page and played, as did a second one after closing the first. A tap while it was loading logged
`prewarm cancelled (user-open)` and loaded the video normally.

Time from tap to `ready`, a different video each time:

| Opened | ms |
|---|---|
| Prewarmed | 250, 305, 379, 501, 693, 1968, 7691 |
| Prewarm off | 1535, 2330, 3833, 9259 |

The few long waits happen both ways and are not explained. Native playback from a prewarmed page was seen once (the 7691 ms
one); YouTube's bot check then sent the later videos to the web player, which took over as intended. Sound was not checked.

The user said the result looks great and asked for it on the phone; the rows above stay open until there is a phone result.

## 58. Menus like the YouTube app's (build 85, 2026-12-27)

Installed on the phone 2026-12-27; no phone result is recorded yet.

| # | Steps on the phone | Go |
|---|---|---|
| 58.a | Cog, upright and in landscape full screen, next to the YouTube app | Same place, size, colours and rows (no On-the-go) |
| 58.b | Quality, Higher picture quality on a 4K video, while it plays | 2160p after a few seconds, no pause; the menu says 2160p |
| 58.c | Then open another 4K video, and restart the app | Higher is still ticked, 2160p by itself |
| 58.d | Data saver, then open another video | 480p or less once the loaded part has played; the next video is on Auto |
| 58.e | Drag the card down, starting on a row; tap outside it | It closes and the row isn't pressed |
| 58.f | A video with many captions or chapters | The list scrolls; dragging the grabber still closes it |
| 58.g | Lock screen, then Unlock | As before |

**Seen in the iOS 27.3 simulator (signed in):** every page except Audio track; both orientations, and turning with the card
open; closing by a tap outside and by a drag from a row; Lock screen; a chapter jump; the card closing when the next
video began. Higher stayed ticked on another video after a restart, and Data saver didn't. Not seen: 1440p/2160p (no VP9
decoder there), a video going down after Data saver, VoiceOver, Reduce Motion.

One video (`XDssAeL3gp0`) fell back to the web player twice when it came next: its stream address answered "not found"
(`NSURLErrorDomain -1100`). Once was with no menu open, and other videos went on natively, so it isn't the menu.

## 59. Less buffering (build 86, 2026-12-27)

Installed on the phone 2026-12-27; no phone result is recorded yet.

| # | Steps on the phone | Go |
|---|---|---|
| 59.a | 2160p on good Wi-Fi for 10 minutes | No stall; stays at 2160p |
| 59.b | 2160p with Network Link Conditioner at about 8 Mbps | Goes to the normal stream without a gap in the sound, tries 1440p once, then stays with a message |
| 59.c | Auto on Wi-Fi for 10 minutes | The loaded part of the bar runs about a minute ahead |
| 59.d | The same on cellular | Plays; loads less far ahead |
| 59.e | A far seek at 2160p, then lock and unlock, then Picture in Picture | As before; the seek alone doesn't lower the quality |
| 59.f | After a day or two: Copy diagnostics | "Native waits" lists what stalled, on `hls` or `page` |

Mac: `scripts/tests/queue/run.sh` covers the rules and the log, `scripts/tests/switch/run.sh` the hidden switch.

**Seen in the iOS 27.3 simulator (signed in):** the normal stream loaded about 60 s ahead. With a test copy that forced the drop, shortened
its waits and played the normal stream in place of VP9: 2160p, normal, 1440p, normal, all without a break. Not seen there: a real stall,
a real shortage, and VP9 itself. Three less watched videos didn't start natively within 14 s, because YouTube's server was late with
the first segment; the unchanged build wasn't tried with those videos.

## 60. Voice boost (build 86, 2026-12-27)

Installed on the phone 2026-12-27. On build 87 the user confirmed that voice boost works there, by ear, and that the sound follows the speed (60.j). The log numbers of 60.a weren't read, and the other rows are open.

| # | Steps on the phone | Go |
|---|---|---|
| 60.a | Play a video natively, cog, More, Voice boost on. Wait 10 seconds, turn it off, then Copy diagnostics | The line "voice boost off, so far:" has `calls=` above 0, `peak=` above 0 and `worst=` under 20 ms |
| 60.j | Build 87: speed 2x, 1.5x and 0.5x, voice boost on and off; also hold for 2x | The sound follows the speed |
| 60.b | Turn it on and off during speech over music | Voice clearer, music quieter; no click. Since build 88 one short gap when first turned on in a video |
| 60.c | A clap, or a face talking close up, with it on | Lips look right (the sound is 84 ms late) |
| 60.d | With it on: seek, 2x speed, next video, restart the app | Still on, no glitches |
| 60.e | 1080p to 2160p and back, with it on and with it off | No gap in the sound |
| 60.f | Lock screen, Picture in Picture, Bluetooth, a phone call; on and off | As before |
| 60.g | AirPlay to a TV, on and off | Sound plays; the boost probably doesn't apply |
| 60.h | 20 minutes with it on | No dropouts; heat and battery fine |
| 60.i | The same video in desktop YouTube with its Voice boost, e.g. `aircAruvnKk` | Close enough by ear |

**Build 87:** in build 86 the sound stayed at 1x at every speed, boosted or not (reported from the phone, 2026-12-27; the same on the Mac).
The tap sat before the speed change. It now sits after it, and the Mac check compares speech at 0.5x, 1.5x and 2x with 1x.

Mac (macOS 27+): `scripts/tests/voice-boost/run.sh`, by itself, since it goes by the clock. Also `scripts/tests/switch/run.sh`.

**Seen in the iOS 27.3 simulator (signed in):** the menu row, its state kept after a restart, and videos playing with it on and off.
The tap itself is never called there, so nothing about the sound was checked. One video of three didn't start natively within 14 s
after a cold launch and went to the web player; §59 saw the same with other videos. Not looked into further.

## 61. Sound and picture in step in hidden PiP (build 88, 2026-12-28)

Reported by the user on 2026-12-29: "everything looks synced up now". Which build, speeds and rows wasn't said, so the rows stay open.

Play natively at up to 1080p. "Hidden" is the PiP window pushed to the side of the screen.

| # | Steps on the phone | Go |
|---|---|---|
| 61.a | Voice boost off, 1.5x, start PiP, hide it for 10 minutes, bring it back | Sound and picture in step |
| 61.b | The same at 0.75x and at 2x | In step |
| 61.c | Voice boost on, 1.5x, the same, then return to the app | In step; not boosted in PiP, boosted again in the app; a short gap at each change |
| 61.d | Voice boost on, 1x, hidden for 10 minutes | In step, still boosted |
| 61.e | Voice boost on and off in the app; next video in PiP at 1.5x | Works; at most one short gap when turned on |

If 61.a still drifts, the tap isn't the cause: compare with build 85 first. If 61.d drifts, never use the tap in PiP.

Mac: `scripts/tests/voice-boost/run.sh` also takes the mix away and gives it back at 1.5x (0.13 s and 0.23 s lost). It can't show the drift.

## 62. Less work nobody sees (build 89, 2026-12-29)

Installed on the phone 2026-12-29. The user went through a short list of these checks and reported "It all works"; no log was read. No visible change intended. **Power isn't measured:** the user skipped the build 88 baseline, so
what 89 saves is unknown. Readings on 89 can still be the baseline for 90.

**How to measure:** Settings > Developer > Performance Trace, turn on Power Profiler and Onlyu, start and stop it from Control Center.
Unplugged (system power reads 0 while charging). Same video, brightness, Wi-Fi and volume; 10 minutes each, twice.
Compare system %/hour with the YouTube app (it has no per-app detail), and CPU, network and MB between Onlyu builds.

| Scenario | Onlyu 88 | 89 | 90 | YouTube app |
|---|---|---|---|---|
| Inline, Auto | | | | |
| Full screen 1080p | | | | |
| Full screen 2160p | | | | |
| Full screen 2160p HDR | | | | |
| Miniplayer, 2160p picked | | | | |
| Locked, sound only | | | | |

| # | Steps on the phone | Go |
|---|---|---|
| 62.a | Lock for 10 minutes; then pause, play, seek and skip from the lock screen | Position right, every button there and working all the time |
| 62.b | The same after a phone call, and after a skip while locked | As 62.a |
| 62.c | Full screen: let a video end, and press Next | The next video starts, title and buttons right |
| 62.d | Full screen: comments, save, like, then leave full screen | Work; the picture sits right on the page |
| 62.e | Inline and full screen: watch the progress bar and time, drag it, automatic captions | Smooth and on time |
| 62.f | Card, expand, PiP, back to the web player | Position right |
| 62.g | Copy diagnostics after a few videos | `usage` lines per place (inline, full, card, pip, away), a `format` line with the codec, `codecs=` on the `tracks:` line |

**Seen in the iOS 27.3 simulator (signed in):** the video page rests in full screen, wakes for Next and for comments, and rests again;
card, expand, lock and unlock; the lock screen's position after 15 s and 40 s. The simulator's lock screen shows no playback buttons on
build 88 either, so 62.a can only be checked on the phone.

**Found there:** locked for 20 s, the player loaded another 15.3 MB and went up to 1080p; locked for 44 s in another video, 13.9 MB.
So video is still downloaded with the screen off. Build 90 limits that.

## 63. Quality limits that save power (build 90, 2026-12-29)

Installed on the phone 2026-12-29, rows open. Rules: `Features/PlaybackPowerPolicy.swift`, tested in `scripts/tests/queue`.

| # | Steps on the phone | Go |
|---|---|---|
| 63.a | Auto, lock for 2 minutes, unlock | No gap in the sound; soft for a few seconds at most, then sharp |
| 63.b | Lock for 10 s | Nothing changes |
| 63.c | Lock through a queue advance, then unlock | As 63.a |
| 63.d | 2160p picked, minimise for 30 s, expand | Steps down and comes back without a gap in the sound |
| 63.e | The same with Picture in Picture | As 63.d |
| 63.f | 2160p saved, Low Power Mode on, open a video | Up to 1080p, one message; picking 2160p by hand plays it; the next video is limited again |
| 63.g | 2160p until the phone is hot | Steps down; doesn't flip back and forth |
| 63.h | Voice boost and 1.5x during 63.a and 63.d | No gap, still boosted |
| 63.i | Copy diagnostics | `power limit:` lines with position, seconds ahead and MB; `usage away` well below build 89 |

**Seen in the iOS 27.3 simulator:** locked for 75 s: 480p from 30 s on, 2.6 MB in the 43 s after that (6.7 MB in the 32 s before,
another part of the same video, so only a hint). After unlocking the sharp stream took over with 0 ms offset before the soft part began.
On the card 2160p gave way after 15 s and was back about 5 s after expanding, 0 ms each. The simulator has no VP9 decoder, so a copy of the
normal stream stood in for the 2160p one (`ONLYU_HIGHRES_SWAP=same`). Heat and Low Power Mode can't be set there: rules tested only.

**Not covered:** a phone locked during Picture in Picture still counts as Picture in Picture, so it isn't limited to 480p.

## 64. Faster start (build 91, 2026-12-31)

Rules: `Features/NativeStartPolicy.swift`, tested in `scripts/tests/queue`. Every start logs its steps, in seconds since the tap:
`first frame … answer= playlist= data= again= ready= page=` (`again`: opened a second time). A timeout logs them too.

| # | Steps on the phone | Go |
|---|---|---|
| 64.a | Tap ten videos in the feed, among them `1YRxoM-JmvI` and `9ChRW_7d1-o` | Right thumbnail and title at once; the video begins in the same place, without a jump |
| 64.b | Open a partly watched video (red bar) | Resumes; the log says `partly watched` or `link=` |
| 64.c | Open a partly watched video from a place without a red bar | Begins at 0 and jumps to the position within 5 s, or resumes at once |
| 64.d | While the thumbnail shows, scroll the page, tap Home, lock the phone (one at a time) | No page video heard; the miniplayer appears; sound starts while locked |
| 64.e | Close a video while it loads | Nothing plays afterwards |
| 64.f | Queue: let a video end, inline and locked | As before |
| 64.g | YouTube history after 64.a | The videos are there |
| 64.h | Copy diagnostics, VPN on and off | `first frame` lines; how often `again=` and `fell back to web` appear |

**Seen in the iOS 27.3 simulator:** `1YRxoM-JmvI` failed as on the phone at first: playlist at 0.6 s, 437 kB received, never ready
within the 4 s allowed then. Seconds later it had its first frame after 1.16 s. Nine little-watched videos opened directly on the Mac
got ready after 1.2 to 5.4 s; for the slowest a second try from 2 s on was ready at 3.7 s, for the others it was no faster.
Another video in the app needed 5.3 s. Hence 6 s and a second try at 2.5 s. The simulator isn't signed in, so 64.b, 64.c and 64.g
are untested there, and so is the red bar's class name.

## 65. Test W: starting from the page's data (build 92, test build only, 2026-12-31)

Can the native player start a video from what YouTube's page loads, without YouTube's native stream? Install with
`ONLYU_NATIVE_VIDEO_SPIKE=1 ONLYU_LAUNCH=0 scripts/run-device.sh`. Then: three-finger double tap, **Test W: start from the page's data**.
It plays 4 videos in 3 ways, 5 s each with sound, then closes. The queue isn't touched.

- `first`: copies from the first byte the page loads. `again720`, `again1080`: the loaded page loads the video once more in that size.
- `RESULT` lines: seconds since the opening for each step; `fromAsk` is the time from asking the page to the first frame.

| # | Check | Go |
|---|---|---|
| 65.a | `SUMMARY` lines | 12 of 12 start, first frame within about 3 s |
| 65.b | `RESULT` lines | `played` close to 5 s, `stalls=0`, `error=-` |
| 65.c | `page:` lines | Every video in `video/webm` with `vp09`, sound in `opus` |
| 65.d | Watch and listen | Sound in step with the lips; no clicks |

**Seen in the iOS 27.3 simulator** (2 videos, no VP9 decoder there, so only up to the first complete segment): 6 of 6, 1.6 to 2.1 s after
the opening and 0.1 to 0.4 s after asking. Most of the time goes to loading a new page. All VP9 and Opus, also at 720p.

**Result on the phone (2026-12-31, build 92, VPN on):** passed. 12 of 12 started, all within 3 s.

| Way | Median | From asking the page | Slowest |
|---|---|---|---|
| `first` | 1.89 s | 0.71 s | 2.53 s |
| `again720` | 2.09 s | 0.79 s | 2.47 s |
| `again1080` | 1.82 s | 0.73 s | 1.97 s |

The `RESULT` lines still in the log (6 of 12) show no stalls, dropped frames or errors. The user saw and heard nothing wrong.

## 66. The page's data in place of YouTube's stream (build 93, 2026-12-31)

Install as in §65. Diagnostics, **Test X: YouTube's stream**: `Refused` or `Slow` pretends so for every video until it is set back or the app is closed.
Lines to look for: `plays from the page's data`, `first frame`, `YouTube's stream at … without a break`, `passed over`.

| # | Steps | Expected |
|---|---|---|
| 66.a | `Refused`, open 3 videos | First frame within about 3 s, sound in step, no web player |
| 66.b | `Refused`, open a half-watched video | Starts where it was left |
| 66.c | `Refused`, seek far ahead, then back | Plays again within a few seconds |
| 66.d | `Slow`, open a video, listen for 20 s | First frame within about 4 s; the change to YouTube's stream at about 10 s can't be heard |
| 66.e | `Refused`, play a video from a queue of 5, lock, press next | Moves on twice, then stops; on return a message, and the third is ready, paused |
| 66.f | `Refused`, play, lock for 3 minutes | Plays on from what is loaded |
| 66.g | `Normal`, a 4K video picked in 2160p, opened half-watched | 4K comes within about 30 s, no `switch to high-res try` lines |

**Seen in the iOS 27.3 simulator**, which can't decode VP9, so YouTube's stream played in its place once the page's data was there: refused 2.0 s, slow 3.3 to 3.6 s, back
without a break (offset 0 ms), a start at 300 s, next with both, two passed over and stopped at the third off screen, web player when the data can't be played.

**Phone, build 93, 2026-12-31 (iOS 27.4, Wi-Fi, VPN on):**

| # | Result |
|---|---|
| 66.a | Passed: first frames 0.43 to 1.11 s, no stalls or dropped frames |
| 66.b | Passed: began at 303 s, first frame 1.25 s |
| 66.c | Passed: played on after seeks to 1025 s and back to 189 s |
| 66.d | **Failed:** web player after 11 s. That video has no VP9 version, so the page sent its picture as H.264 in MP4, which `HighResStream` couldn't read. Fixed in build 94, open again on the phone |
| 66.e | Not run |
| 66.f, 66.g | Not reported |

**Build 94:** H.264 from the page (`MP4Parser`). Mac: `scripts/tests/remux-mp4/run.sh`. The simulator decodes H.264, so this runs there for real:
`fWl4E85Q0uw` refused 1.55 s; slow 4.48 s, then YouTube's stream at 10 s, offset 0 ms; `uSLDNcL21cQ` refused at 300 s 1.18 s.

| # | Steps | Expected |
|---|---|---|
| 66.h | `Slow`, open `fWl4E85Q0uw`, listen for 20 s | `head avc1 … taken=1`, native start, then `YouTube's stream at … without a break` |
| 66.i | `Refused`, open the same video, seek ahead and back | Plays natively |

**66.d and 66.h passed on the phone** (build 94, 2026-12-31, Wi-Fi, VPN on): from 39 s, first frame 3.52 s, no stalls or dropped frames; YouTube's stream at 56 s,
offset 0 ms. Getting that stream ready took 10.4 s (2.7 s in the simulator) while the page's data played on. It was at 720p 5 s after the move. 66.e and 66.i are open.

**Build 95:** the page-data playlist says it has no captions (`CLOSED-CAPTIONS=NONE`). Without it AVPlayer listed an empty "CC" track, which was picked over the automatic captions.
The simulator met a real bot check on the same day (IPv4, no VPN): native started from the page's data, first frame 5.16 s, of which 3.08 s was the wait for YouTube's answer.

## 67. Onlyu's controls over the page's picture (build 96, 2026-12-31)

Install as in §65. Diagnostics, **Test X: YouTube's stream**: `Page picture` sends every video this way until it is set back or the app is
closed (`ONLYU_NATIVE_FAIL=page` at launch does the same). Lines to look for: `controls over the page's picture`, `full screen`,
`the page has something to ask`, `YouTube's autoplay cancelled`, `controls removed`.

| # | Steps | Expected |
|---|---|---|
| 67.a | `Normal`, open a live stream | Onlyu's controls with a red LIVE badge, no scrubber; no YouTube controls at any time |
| 67.b | `Normal`, open an age-restricted video | YouTube's question can be answered; only the chevron is over it. The controls come back once it plays |
| 67.c | `Normal`, open a copy-protected video, if there is one | Plays under Onlyu's controls |
| 67.d | `Page picture`, open an ordinary video | Play, pause, skip, scrubber, speed, quality and captions work |
| 67.e | Each of these: lock, pause and play on the lock screen | Sound goes on, and the buttons work |
| 67.f | Each: Picture in Picture by the button, then leave the app | The floating window opens from a real tap and plays on |
| 67.g | Each: full screen, upright and turned | Fills the width or height, never pauses |
| 67.h | Each: chevron, card buttons, tap the card | The card plays on, pauses, closes and opens again |
| 67.i | `Page picture`, queue of 3, let one end in full screen | The next one starts, still in full screen |
| 67.j | `Page picture`, no queue, let one end | 5 s countdown, then the suggestion. Cancel stops it, and YouTube doesn't open one either |
| 67.k | `Refused`, queue of 5, lock, press next (66.e, still open) | Moves on twice, then stops |

**Seen in the iOS 27.3 simulator:** 67.a (`4t4AQ15yj1M`: LIVE badge, full screen, menu), 67.d, 67.g, 67.h without the close button, 67.i,
67.j without Cancel; going to Settings and back played on; a video that can't be played shows YouTube's reason under the chevron; from the
page's picture to native in full screen. By real taps: play, pause, Picture in Picture on and off, chevron, pause on the card, opening the
card, full screen. Speed, captions and seeking were called, not tapped.
Not seen there: an age-restricted or a copy-protected video, the lock screen, and the page's process dying under the controls.

**Live streams and native:** YouTube's answer for a live video does carry a stream address (`hls=1 live=1`), which is for a later plan.
