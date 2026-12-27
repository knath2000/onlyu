#!/usr/bin/env bash
# Syntax-check all injected scripts and run the script harnesses (needs Node 18+).
# background.test.mjs takes ~10 s because it waits out the real 2 s / 6 s timing windows.
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v node >/dev/null 2>&1; then
  echo "node not found; skipping script tests" >&2
  exit 0
fi

for f in Onlyu/Scripts/*.js; do
  node --check "$f"
  echo "syntax ok: $f"
done

# The harnesses share nothing, so they run together; output is printed in order at the end.
logs="$(mktemp -d)"
trap 'rm -rf "$logs"' EXIT
names=()
pids=()
run() {
  local name="$1"
  shift
  "$@" >"$logs/$name" 2>&1 &
  names+=("$name")
  pids+=("$!")
}

run page-idle node scripts/tests/page-idle.test.mjs Onlyu/Scripts/page-idle.js
run codec-guard node scripts/tests/codec-guard.test.mjs Onlyu/Scripts/codec-guard.js
run adblock node scripts/tests/adblock.test.mjs Onlyu/Scripts/adblock.js
run fullscreen node scripts/tests/fullscreen.test.mjs Onlyu/Scripts/fullscreen.js
run background node scripts/tests/background.test.mjs Onlyu/Scripts/background.js
run background-intent node scripts/tests/background-intent.test.mjs Onlyu/Scripts/background.js
run audio-handoff node scripts/tests/audio-handoff.test.mjs Onlyu/Scripts/audio-handoff.js
run native-audio node scripts/tests/native-audio.test.mjs Onlyu/Scripts/native-audio.js
run native-video node scripts/tests/native-video.test.mjs Onlyu/Scripts/native-video.js
run ui-cleanup node scripts/tests/ui-cleanup.test.mjs Onlyu/Scripts/ui-cleanup.js
run queue-bridge node scripts/tests/queue-bridge.test.mjs Onlyu/Scripts/queue-bridge.js
run native-player node scripts/tests/native-player.test.mjs Onlyu/Scripts/native-player.js
run watch-lifecycle node scripts/tests/watch-lifecycle.test.mjs Onlyu/Scripts/watch-lifecycle.js
run watch-audio-gate node scripts/tests/watch-audio-gate.test.mjs Onlyu/Scripts/watch-audio-gate.js
run miniplayer node scripts/tests/miniplayer.test.mjs Onlyu/Scripts/miniplayer.js
run watch-router node scripts/tests/watch-router.test.mjs Onlyu/Scripts/watch-router.js
run tab-bar node scripts/tests/tab-bar.test.mjs Onlyu/Scripts/tab-bar.js
run media-tap node scripts/tests/media-tap.test.mjs Onlyu/Scripts/media-tap.js
run top-bar node scripts/tests/top-bar.test.mjs Onlyu/Scripts/top-bar.js
if command -v swiftc >/dev/null 2>&1; then
  run queue scripts/tests/queue/run.sh
  run browser scripts/tests/browser/run.sh
else
  echo "swiftc not found; skipping queue and browser rules harnesses" >&2
fi

failed=0
for i in "${!pids[@]}"; do
  if ! wait "${pids[$i]}"; then
    failed=1
    echo "FAILED: ${names[$i]}" >&2
  fi
  cat "$logs/${names[$i]}"
done
exit "$failed"
