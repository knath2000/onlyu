#!/usr/bin/env bash
# Plays the Test V clips in AVPlayer on this Mac through the app's own loopback server.
set -euo pipefail
cd "$(dirname "$0")/../../.."
scripts/make-vp9-clips.sh
bin="$(mktemp -d)"
trap 'rm -rf "$bin"' EXIT
swiftc -D ONLYU_NATIVE_VIDEO_SPIKE -o "$bin/vp9" Onlyu/App/LoopbackServer.swift Onlyu/App/LoopbackClipServer.swift scripts/tests/vp9/main.swift
"$bin/vp9" build/vp9-clips "${1:-10}"
