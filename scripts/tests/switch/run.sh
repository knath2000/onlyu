#!/usr/bin/env bash
# Checks on this Mac that SeamlessSwitch.swift moves between two HLS streams without a break. Needs
# ffmpeg for the samples (kept in build/). Run it by itself: it goes by the clock.
set -euo pipefail
cd "$(dirname "$0")/../../.."
out="$PWD/build/switch-samples"
if [[ ! -f "$out/done" ]]; then
  for name in low high; do
    mkdir -p "$out/$name"
    size=320x180; [[ "$name" == high ]] && size=1280x720
    ffmpeg -hide_banner -loglevel error -y -f lavfi -i "testsrc=size=$size:rate=30:duration=90" \
      -f lavfi -i "sine=440:duration=90:sample_rate=48000" -c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 60 \
      -c:a aac -ac 2 -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_type fmp4 "$out/$name/index.m3u8"
  done
  touch "$out/done"
fi
bin="$(mktemp -d)"
trap 'rm -rf "$bin"' EXIT
swiftc -suppress-warnings -o "$bin/switch" Onlyu/App/LoopbackServer.swift \
  Onlyu/App/SeamlessSwitch.swift scripts/tests/switch/main.swift
"$bin/switch" "$out"
