#!/usr/bin/env bash
# Compiles the app's UIKit-free browser and stream rules for macOS and runs main.swift against them.
set -euo pipefail
cd "$(dirname "$0")/../../.."
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
swiftc -swift-version 5 -o "$out/browser-tests" \
  Onlyu/Web/PrewarmPolicy.swift Onlyu/Web/MiniplayerCardLayout.swift \
  Onlyu/Support/JSLiteral.swift Onlyu/Support/YouTubeURL.swift \
  Onlyu/Features/NativeStreamAnswer.swift Onlyu/Features/NativeRequestLog.swift \
  Onlyu/Bridge/BridgeMessage.swift \
  scripts/tests/browser/main.swift
"$out/browser-tests"
