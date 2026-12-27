#!/usr/bin/env bash
# Makes the synthetic VP9 clips for Test V (docs/TESTING.md §54) in build/vp9-clips. Needs ffmpeg.
# They are large and never committed; run-device.sh puts them in the app only for a test build.
# Each clip is 16 s in 2 s fMP4 segments: vp9-<name>-init.mp4, vp9-<name>-0.m4s ... -7.m4s.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="$PWD/build/vp9-clips"
mkdir -p "$OUT"

make_clip() {
  local name="$1" size="$2" fps="$3" rate="$4"
  [[ -f "$OUT/vp9-$name.done" ]] && return
  echo "==> VP9 clip $name ($size, $fps fps, $rate)"
  # Moving shapes plus noise, so the decoder has real work at a bitrate like YouTube's.
  (cd "$OUT" && ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "testsrc2=size=$size:rate=$fps:duration=16,noise=alls=12:allf=t" \
    -pix_fmt yuv420p -c:v libvpx-vp9 -profile:v 0 -deadline realtime -cpu-used 8 \
    -row-mt 1 -tile-columns 3 -b:v "$rate" -maxrate "$rate" -bufsize "$rate" \
    -g $((fps * 2)) -keyint_min $((fps * 2)) \
    -color_primaries bt709 -color_trc bt709 -colorspace bt709 -tag:v vp09 -an \
    -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 \
    -hls_fmp4_init_filename "vp9-$name-init.mp4" -hls_segment_filename "vp9-$name-%d.m4s" \
    "vp9-$name.m3u8")
  touch "$OUT/vp9-$name.done"
}

make_clip 1440p60 2560x1440 60 16M
make_clip 2160p30 3840x2160 30 20M
make_clip 2160p60 3840x2160 60 35M
