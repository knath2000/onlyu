#!/usr/bin/env bash
# Build (automatic signing with the personal team), install and launch Onlyu on the paired iPhone.
# See docs/SETUP.md. Re-run this after the 7-day free-provisioning profile expires.
set -euo pipefail
cd "$(dirname "$0")/.."

DEVICE_ID="${ONLYU_DEVICE_ID:-00008120-000A75340AC0201E}"
BUNDLE_ID="${ONLYU_BUNDLE_ID:-com.knath88.onlyu}"
CONFIGURATION="${ONLYU_CONFIGURATION:-Debug}"

if ! xcrun devicectl list devices 2>/dev/null | grep -q "$DEVICE_ID"; then
  echo "error: iPhone $DEVICE_ID is not listed by devicectl. Unlock it, connect USB or the same Wi-Fi, and retry." >&2
  echo "       xcrun devicectl list devices" >&2
  exit 1
fi

echo "==> Building $CONFIGURATION for $DEVICE_ID"
xcodebuild \
  -project Onlyu.xcodeproj \
  -scheme Onlyu \
  -destination "platform=iOS,id=${DEVICE_ID}" \
  -configuration "$CONFIGURATION" \
  -derivedDataPath build \
  -allowProvisioningUpdates \
  build

APP_PATH="build/Build/Products/${CONFIGURATION}-iphoneos/Onlyu.app"
if [[ ! -d "$APP_PATH" ]]; then
  echo "error: built app not found at $APP_PATH" >&2
  exit 1
fi

echo "==> Installing $APP_PATH"
xcrun devicectl device install app --device "$DEVICE_ID" "$APP_PATH"

echo "==> Launching $BUNDLE_ID"
xcrun devicectl device process launch --device "$DEVICE_ID" "$BUNDLE_ID"
