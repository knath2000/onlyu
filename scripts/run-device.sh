#!/usr/bin/env bash
# Build (automatic signing with the personal team), install and launch Onlyu on the paired iPhone.
# See docs/SETUP.md. Re-run this after the 7-day free-provisioning profile expires.
set -euo pipefail
cd "$(dirname "$0")/.."

DEVICE_ID="${ONLYU_DEVICE_ID:-00008120-000A75340AC0201E}"
BUNDLE_ID="${ONLYU_BUNDLE_ID:-com.knath88.onlyu}"
CONFIGURATION="${ONLYU_CONFIGURATION:-Debug}"

# Onlyu is normally started from the home screen. `devicectl ... launch` starts it stopped at
# a debugger entry point ("waiting for the debugger"), which leaves the app frozen, so launching
# is opt-out: pass ONLYU_LAUNCH=0 to install only.
LAUNCH="${ONLYU_LAUNCH:-1}"

if ! xcrun devicectl list devices 2>/dev/null | grep -q "$DEVICE_ID"; then
  echo "error: iPhone $DEVICE_ID is not listed by devicectl. Unlock it, connect USB or the same Wi-Fi, and retry." >&2
  echo "       xcrun devicectl list devices" >&2
  exit 1
fi

# The native-video test is compiled in, so it is there when opened from the home screen.
# A later build without the variable removes it.
SPIKE_SETTINGS=()
if [[ "${ONLYU_NATIVE_VIDEO_SPIKE:-0}" == "1" ]]; then
  SPIKE_SETTINGS=('SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) ONLYU_NATIVE_VIDEO_SPIKE')
fi

# Test V's clips are large and generated, so they are in the project only while a test build runs.
CLIPS_IN_APP="Onlyu/Resources/vp9-clips"
rm -rf "$CLIPS_IN_APP"
if [[ "${ONLYU_NATIVE_VIDEO_SPIKE:-0}" == "1" ]]; then
  scripts/make-vp9-clips.sh
  trap 'rm -rf "$CLIPS_IN_APP"' EXIT
  mkdir -p "$CLIPS_IN_APP"
  cp build/vp9-clips/*.m4s build/vp9-clips/*-init.mp4 "$CLIPS_IN_APP/"
fi

echo "==> Building $CONFIGURATION for $DEVICE_ID"
xcodebuild \
  -project Onlyu.xcodeproj \
  -scheme Onlyu \
  -destination "platform=iOS,id=${DEVICE_ID}" \
  -configuration "$CONFIGURATION" \
  -derivedDataPath build \
  -allowProvisioningUpdates \
  ${SPIKE_SETTINGS[@]+"${SPIKE_SETTINGS[@]}"} \
  build

APP_PATH="build/Build/Products/${CONFIGURATION}-iphoneos/Onlyu.app"
if [[ ! -d "$APP_PATH" ]]; then
  echo "error: built app not found at $APP_PATH" >&2
  exit 1
fi

echo "==> Installing $APP_PATH"
xcrun devicectl device install app --device "$DEVICE_ID" "$APP_PATH"

if [[ "$LAUNCH" == "1" ]]; then
  echo "==> Launching $BUNDLE_ID"
  if [[ "${ONLYU_DISABLE_NATIVE_AUDIO:-0}" == "1" && "${ONLYU_NATIVE_VIDEO_SPIKE:-0}" == "1" ]]; then
    echo "    (native-audio spike disabled; dormant native-video spike enabled)"
    xcrun devicectl device process launch --device "$DEVICE_ID" \
      -e '{"ONLYU_DISABLE_NATIVE_AUDIO":"1","ONLYU_NATIVE_VIDEO_SPIKE":"1"}' "$BUNDLE_ID"
  elif [[ "${ONLYU_DISABLE_NATIVE_AUDIO:-0}" == "1" ]]; then
    echo "    (native-audio spike disabled via ONLYU_DISABLE_NATIVE_AUDIO=1)"
    xcrun devicectl device process launch --device "$DEVICE_ID" \
      -e '{"ONLYU_DISABLE_NATIVE_AUDIO":"1"}' "$BUNDLE_ID"
  elif [[ "${ONLYU_NATIVE_VIDEO_SPIKE:-0}" == "1" ]]; then
    echo "    (dormant native-video spike re-enabled via ONLYU_NATIVE_VIDEO_SPIKE=1)"
    xcrun devicectl device process launch --device "$DEVICE_ID" \
      -e '{"ONLYU_NATIVE_VIDEO_SPIKE":"1"}' "$BUNDLE_ID"
  else
    xcrun devicectl device process launch --device "$DEVICE_ID" "$BUNDLE_ID"
  fi
else
  echo "==> Installed. Open Onlyu from the iPhone home screen."
fi
