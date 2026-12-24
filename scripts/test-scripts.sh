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

node scripts/tests/codec-guard.test.mjs Onlyu/Scripts/codec-guard.js
node scripts/tests/adblock.test.mjs Onlyu/Scripts/adblock.js
node scripts/tests/fullscreen.test.mjs Onlyu/Scripts/fullscreen.js
node scripts/tests/background.test.mjs Onlyu/Scripts/background.js
node scripts/tests/audio-handoff.test.mjs Onlyu/Scripts/audio-handoff.js
node scripts/tests/native-audio.test.mjs Onlyu/Scripts/native-audio.js
node scripts/tests/native-video.test.mjs Onlyu/Scripts/native-video.js
node scripts/tests/ui-cleanup.test.mjs Onlyu/Scripts/ui-cleanup.js
node scripts/tests/queue-bridge.test.mjs Onlyu/Scripts/queue-bridge.js
node scripts/tests/watch-lifecycle.test.mjs Onlyu/Scripts/watch-lifecycle.js
node scripts/tests/watch-audio-gate.test.mjs Onlyu/Scripts/watch-audio-gate.js
node scripts/tests/miniplayer.test.mjs Onlyu/Scripts/miniplayer.js
node scripts/tests/watch-router.test.mjs Onlyu/Scripts/watch-router.js
node scripts/tests/tab-bar.test.mjs Onlyu/Scripts/tab-bar.js
