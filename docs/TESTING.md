# Acceptance test checklist

Run on the physical iPhone ("Kayla's iPhone"), Debug build, signed in to a Google account with a normal (ad-supported) YouTube profile, on Wi-Fi unless stated. Mark a section as passing only when every row passes. Record date, app build and script versions at the top (visible in the diagnostics sheet from Phase 6; before that, check the bridge logs).

| Run | Date | Build | adblock.js | background.js | fullscreen.js | queue-bridge.js | Pass? |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 |  |  |  |  |  |  |  |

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

## 5. Queue & sleep timer (Phase 5)

| ID | Steps | Expected |
| --- | --- | --- |
| 5.1 | Add three different videos to the queue (via the chosen add flow) | Queue sheet lists them in order with titles, in the order added |
| 5.2 | Reorder and remove one item in the sheet | Order updates; removed item is gone on relaunch |
| 5.3 | Play the first queued item through to the end | Next item starts automatically within a few seconds; plays with audio |
| 5.4 | While a queued item is playing, skip to the next from the queue sheet | Current item stops; next starts; no double audio |
| 5.5 | With the native queue empty, let a normal video end | YouTube's own autoplay/playlist behaviour is unchanged (we do not interfere) |
| 5.6 | Play a YouTube playlist and let it auto-advance | Playlist advances normally; native queue stays untouched |
| 5.7 | Force-quit and relaunch after 5.1 | Queue persists |
| 5.8 | Start sleep timer for 5 minutes; background the app | Audio stops at ~5 minutes; no crash; lock-screen state shows paused |
| 5.9 | Start sleep timer "end of video" on a video with ~1 minute left | Stops at the end; next video does not start from the native queue |
| 5.10 | Cancel a running sleep timer | Playback continues past the original deadline |

## 6. Stability & polish (Phase 6)

| ID | Steps | Expected |
| --- | --- | --- |
| 6.1 | Continuous mixed session: 20 minutes of video, background audio, PiP, queue advances, rotation, lock/unlock | No crash, no hang; audio never stuck; memory returns to baseline after leaving watch pages |
| 6.2 | Launch from cold start | Reaches YouTube home in a reasonable time (note seconds); no flash of white |
| 6.3 | Diagnostics sheet | Shows all five script versions, rule list compiled + count, prune/dismiss stats, current URL, recent logs; "Reload page" works; "Copy diagnostics" produces text |
| 6.4 | Turn airplane mode on, play a cached-free page, turn it off | Graceful offline page; reconnect works without relaunch |
| 6.5 | 20 minutes of background audio | Battery drain acceptable (record %/20 min for comparison) |
| 6.6 | Re-sign cycle: wait for 7-day expiry (or revoke profile), run `scripts/run-device.sh` | App reinstalls and launches; signed-in account and queue are still there |

## 7. Smoke test for the weekly re-sign

1. Play the first ad-test video; confirm a few minutes of uninterrupted playback.
2. Lock the screen for 2 minutes; confirm audio continues.
3. Enter fullscreen → PiP → press Home; confirm the PiP window keeps playing.
4. Queue two videos and confirm the second starts after the first ends.
5. Open diagnostics and confirm every script shows the latest version.
