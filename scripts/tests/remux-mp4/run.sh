#!/usr/bin/env bash
# Checks on this Mac that the page's H.264 in MP4 reaches AVPlayer (MP4Parser.swift, HighResStream.swift).
# Needs ffmpeg for the sample files (kept in build/).
set -euo pipefail
cd "$(dirname "$0")/../../.."
out="$PWD/build/remux-mp4-samples"
if [[ ! -f "$out/done" ]]; then
  mkdir -p "$out"
  # As YouTube's: one fragment for each keyframe, B-frames, and one index after the header.
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i "color=c=black:size=320x180:rate=30:duration=30" \
    -vf "geq=lum='16+mod(N,200)':cb=128:cr=128,scale=1920:1080:flags=neighbor" -c:v libx264 -preset veryfast -bf 2 \
    -g 9999 -sc_threshold 0 -force_key_frames "0,4.5,10.3,14.9,20.1,25.9" -video_track_timescale 15360 \
    -movflags +frag_keyframe+empty_moov+default_base_moof+global_sidx+delay_moov "$out/v.mp4" &
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i "sine=440:duration=30:sample_rate=48000" -ac 2 \
    -c:a libopus -b:a 128k -cluster_time_limit 10000 "$out/a.webm" &
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i "sine=440:duration=30:sample_rate=44100" -ac 2 -c:a aac \
    -frag_duration 10000000 -movflags +empty_moov+default_base_moof+global_sidx+delay_moov "$out/a.mp4" &
  wait
  touch "$out/done"
fi
bin="$(mktemp -d)"
trap 'rm -rf "$bin"' EXIT
swiftc -suppress-warnings -o "$bin/remux" Onlyu/App/WebMRemuxer.swift Onlyu/App/MP4Parser.swift \
  Onlyu/App/HighResStream.swift Onlyu/App/LoopbackServer.swift scripts/tests/remux-mp4/main.swift
"$bin/remux" "$out"
