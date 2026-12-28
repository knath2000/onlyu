#!/usr/bin/env bash
# Checks on this Mac (macOS 27+) that VoiceBoost.swift works on an HLS stream: the sound comes through,
# in stereo, as late as expected and at the player's speed, with the background quieter. Needs ffmpeg for the sample (kept in build/).
# Silent. Run it by itself: it goes by the clock.
set -euo pipefail
cd "$(dirname "$0")/../../.."
out="$PWD/build/voice-boost-sample"
if [[ ! -f "$out/done" ]]; then
  mkdir -p "$out"
  text="The quick brown fox jumps over the lazy dog. She sells sea shells by the sea shore, and the shells she sells are surely sea shells. Peter Piper picked a peck of pickled peppers."
  say -o "$out/speech.aiff" "$text"
  # 0 to 12 s: a click each second, on the right only. From 14 s: speech over steady noise.
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i "testsrc=size=320x180:rate=30:duration=30" \
    -f lavfi -i "aevalsrc=0|if(lt(t\,12.5)*lt(mod(t+0.5\,1)\,0.002)\,0.7*sin(2*PI*1500*t)\,0):s=48000:d=30" \
    -f lavfi -i "anoisesrc=color=pink:amplitude=0.12:sample_rate=48000:duration=30:seed=7" -i "$out/speech.aiff" \
    -filter_complex "[2]volume='gte(t,14)':eval=frame,pan=stereo|c0=c0|c1=c0[n];[3]aresample=48000,volume=0.6,adelay=16000:all=1,pan=stereo|c0=c0|c1=c0,apad=whole_dur=30[s];[1][n][s]amix=inputs=3:normalize=0:duration=first[a]" \
    -map 0:v -map "[a]" -c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 60 -c:a aac -b:a 192k -ac 2 \
    -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_type fmp4 "$out/index.m3u8"
  touch "$out/done"
fi
bin="$(mktemp -d)"
trap 'rm -rf "$bin"' EXIT
swiftc -suppress-warnings -D VOICE_BOOST_TEST -o "$bin/voice" Onlyu/App/LoopbackServer.swift \
  Onlyu/App/SeamlessSwitch.swift Onlyu/App/VoiceBoost.swift scripts/tests/voice-boost/main.swift
# Each part is a process of its own, so they can run together.
pids=()
for part in timing speech switch rest speed; do
  "$bin/voice" "$out" "$part" >"$bin/$part.log" 2>&1 &
  pids+=("$!")
done
failed=0
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
cat "$bin/timing.log" "$bin/speech.log" "$bin/switch.log" "$bin/rest.log" "$bin/speed.log"
[[ "$failed" == 0 ]] && echo "voice boost: ok" || echo "voice boost: FAILED"
exit "$failed"
