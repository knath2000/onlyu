#!/usr/bin/env bash
# Checks the WebM to fMP4 path on this Mac. Needs ffmpeg for the sample files (kept in build/).
set -euo pipefail
cd "$(dirname "$0")/../../.."
out="$PWD/build/remux-samples"
if [[ ! -f "$out/done2" ]]; then
  mkdir -p "$out"
  keys="0,1.5,6.3,11.2,14.9,20.1,21.0,25.9,29.8,34.7,39.9,44.8"
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i "color=c=black:size=320x180:rate=30:duration=47" \
    -vf "geq=lum='16+mod(N,200)':cb=128:cr=128,scale=3840:2160:flags=neighbor" -c:v libvpx-vp9 -deadline realtime \
    -cpu-used 8 -row-mt 1 -tile-columns 3 -b:v 8M -g 9999 -force_key_frames "$keys" \
    -cluster_time_limit 30000 -cluster_size_limit 900000000 "$out/v.webm" &
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i "sine=440:duration=47:sample_rate=48000" -ac 2 \
    -c:a libopus -b:a 128k -cluster_time_limit 10000 "$out/a.webm" &
  wait
  touch "$out/done2"
fi
bin="$(mktemp -d)"
trap 'rm -rf "$bin"' EXIT
swiftc -suppress-warnings -D ONLYU_NATIVE_VIDEO_SPIKE -o "$bin/remux" Onlyu/App/WebMRemuxer.swift \
  Onlyu/App/HighResStream.swift Onlyu/App/LoopbackServer.swift scripts/tests/remux/main.swift
"$bin/remux" "$out"
