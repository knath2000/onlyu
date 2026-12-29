# Research: YouTube's Voice boost, and Onlyu's own

Investigation date: 2026-12-27. Client checks were signed out, from one Mac.

## Short answer

- YouTube makes the boosted sound **on its servers**, as another audio track of the same video. The player switches to it. Nothing found points to processing on the device.
- Onlyu can't get that track by the ways it uses today. Only YouTube's desktop `WEB` client returned it.
- Onlyu does its own on iOS 27: `Onlyu/App/VoiceBoost.swift` processes the native player's sound as it plays. It resembles YouTube's result, and doesn't match it.

## What Google says

- Voice boost makes dialogue easier to hear by turning down background sounds. It isn't on every video, and turning it on turns Stable volume off. ([Help](https://support.google.com/youtube/answer/14106294?hl=en))
- Help lists it for **computer and TV only**. The iPhone page has only Stable volume. ([Help, iOS](https://support.google.com/youtube/answer/14106294?hl=en&co=GENIE.Platform%3DiOS)) Whether the iPhone app has it is unconfirmed. Premium isn't mentioned either way.
- Creators can turn off "Let YouTube enhance audio quality" for future uploads. ([Help](https://support.google.com/youtube/answer/16619284?hl=en))

## How it works

Shown by code:

- YouTube.js sets `is_vb` from `isVb` or the xtag `vb=1`, apart from `is_drc` (Stable volume). ([Format.ts](https://github.com/LuanRT/YouTube.js/blob/0868d70cb47d48029cdffa6bc3e2b314c8601676/src/parser/classes/misc/Format.ts#L225-L226))
- The SABR request has `drc_enabled = 46` and `enable_voice_boost = 76`. ([client_abr_state.proto](https://github.com/LuanRT/googlevideo/blob/407a418cf23d2a17fb82d32ca3b04a8bc0521bb0/protos/video_streaming/client_abr_state.proto#L34-L53))
- YouTube's player script (build `4c4e7363`) keeps the choice as `yt-player-voice-boost`, picks the boosted formats when it is `2`, and writes it to field 76. ([player script](https://m.youtube.com/s/player/4c4e7363/player-plasma-es6-tcl-en_US.vflset/base.js))
- yt-dlp's open SABR pull request calls these tracks `-vb`, "AI-voice boosted" ([13515](https://github.com/yt-dlp/yt-dlp/pull/13515)); its main branch only knows DRC ([_video.py](https://github.com/yt-dlp/yt-dlp/blob/526601c4a3910b18638c9def33cb677dfa901317/yt_dlp/extractor/youtube/_video.py#L3603-L3609)).
- SmartTube tells original, DRC and voice boost apart and saw `vb=1` on the segments. ([6329](https://github.com/yuliskov/SmartTube/pull/6329))

"AI" is yt-dlp's word, not Google's. That a speech-separation model makes the track is a guess.

| Client | Boosted track | How it is delivered |
|---|---|---|
| `WEB` | Yes, 3 of 3 videos (itags 140 and 251) | SABR only |
| `MWEB` (the web view) | No, 0 of 4; DRC on at least two | SABR only |
| `IOS` | No, 0 of 2; DRC there | SABR only |
| `IOS_PRODUCER` (the native player) | No, 0 of 2; no DRC | HLS, and direct 139/140 |

Videos: `aircAruvnKk`, `UF8uR6Z6KLc`, `iLivnrQ2sEo`; `QpUz-gvl0ZU` for `MWEB` only. Both HLS manifests had one audio rendition per group, named "Default".

## Ways considered

1. **Process the native player's sound (built).** No request to YouTube, nothing to keep in step.
2. **Fetch YouTube's track and serve it as local HLS.** Needs a `WEB` session, SABR and a trusted PoToken. Fragile, and close to working around bot checks, which this project doesn't do.
3. **The mobile page's own switch.** Its player has `setVoiceBoostUserPreference`, but the flag `html5_enable_voice_boost` was missing on the two mobile pages checked, and there is no boosted track to pick.
4. **Web Audio in the page.** WebKit gives no sound for MSE. ([266922](https://bugs.webkit.org/show_bug.cgi?id=266922), [256445](https://bugs.webkit.org/show_bug.cgi?id=256445), [180696](https://bugs.webkit.org/show_bug.cgi?id=180696))
5. **iOS's Enhance Dialogue.** The app's `.moviePlayback` mode makes it eligible (SDK header `AVAudioSessionTypes.h`). No way for an app to turn it on was found.

## The tap on iOS 27

Before iOS 27 an audio mix only works on files. ([QA1716](https://developer.apple.com/library/archive/qa/qa1716/_index.html)) iOS 27 adds a mix for all tracks of a stream ([mixID](https://developer.apple.com/documentation/avfoundation/avaudiomixinputparameterstrackid/mixid)), whose tap has to come from `MTAudioProcessingTapCreateWithPreferredFormat` (SDK header `AVAudioMix.h`).

Measured on macOS 27.4 with a local HLS stream. The first and third go against the header `MTAudioProcessingTap.h`:

- **There is no looking ahead.** Asked twice in one call, the tap gives the same sound again; one request gives at most 4,096 frames, and what goes beyond the current moment isn't what comes next. So a unit's delay can't be hidden, and boosted sound is late by it.
- **A tap before the effects (`PreEffects`) makes a stream's sound stay at 1x** while the clock and the picture follow the speed. After them (`PostEffects`) the sound is right, and the tap gets it already sped up.
- **The start of a stream, also after a seek, is only marked in the flags that come with the sound**, not in those `process` gets.
- The player's volume is applied before the tap, and is heard about 0.3 s after it is set. `SeamlessSwitch` crosses slowly and waits for that, or a change of stream had a gap of 0.3 s.
- Giving a playing item its mix loses about 0.25 s. So with voice boost on an item has one from the start, and turning it off happens inside it.
- After a start at a set time, the tap's own time stamps can be off by more than a second.

| Unit (48 kHz stereo) | Delay |
|---|---|
| `AUSoundIsolation`, standard voice (used) | 76 ms |
| `AUSoundIsolation`, high-quality voice | 132 ms |
| `AUDynamicsProcessor` | 5 ms |
| `AUPeakLimiter` | 2 ms |

**It never runs in the iOS 27.3 simulator.** There a stream's tap isn't called, however it is attached (whole mix or track, before or after loading), while a file's tap by track is. On the Mac the same code gets sound from YouTube's own HLS stream. On an iPhone it works too (the user, by ear, build 87).

The delay depends on the channels, so it is read after setup. In all, boosted sound is 83.7 ms late. On the test sample, noise went down by 9 dB and speech up by 1.6 dB.

## Drift in hidden Picture in Picture

Reported from the phone on build 87: slowed or sped up, with the Picture in Picture window pushed to the side, sound and picture
drift apart after a while. Only since builds 86/87, only while hidden, and a seek or pause puts it right. Every item had the tap
then, also with voice boost off. Build 88 removes it in Picture in Picture at any speed but 1x, and leaves it out when voice boost is off.

The cause inside iOS isn't proven. A guess: the tap gets less sound than it asked for, and iOS fills the rest with silence. `short=`
in the log line "voice boost paused in picture in picture" counts that, but only up to the removal. The Mac shows `short=0` and has no such window.

## Open

- Whether build 88 ends the drift (TESTING.md §61).
- Whether 84 ms is noticeable on lips. If it is, dropping `AUSoundIsolation` leaves 7 ms, and little of the effect.
