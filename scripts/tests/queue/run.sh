#!/usr/bin/env bash
# Compiles the app's queue sources for macOS and runs main.swift against them.
set -euo pipefail
cd "$(dirname "$0")/../../.."
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
swiftc -swift-version 5 -o "$out/queue-tests" \
  Onlyu/Features/NativeStartPolicy.swift Onlyu/Features/NativeRequestLog.swift Onlyu/Features/WatchHistory.swift \
  Onlyu/Features/NowPlayingEntry.swift Onlyu/Features/HighResFeedPolicy.swift Onlyu/Features/PlaybackPowerPolicy.swift Onlyu/Features/PlaybackStallLog.swift Onlyu/Features/PlayerFeatures.swift \
  Onlyu/Features/QueueStore.swift Onlyu/Features/QueueCoordinator.swift \
  Onlyu/Bridge/BridgeMessage.swift "$(find Onlyu -name 'Log*.swift' | head -1)" \
  scripts/tests/queue/main.swift
"$out/queue-tests"
