#!/usr/bin/env bash
# Syntax-check all injected scripts and run the adblock.js pruning harness (needs Node 18+).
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

node scripts/tests/adblock.test.mjs Onlyu/Scripts/adblock.js
