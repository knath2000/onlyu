# Setup: build and install on the iPhone

Onlyu is installed directly on one iPhone with a free Apple Personal Team. No App Store, TestFlight, or paid account is involved.

## Machine and device facts (recorded 2026-12-19)

| Item | Value |
| --- | --- |
| Mac | macOS 27.4, Xcode 27.3, Swift 6.4.4 |
| iPhone | "Kayla's iPhone" — iPhone 14 Pro, UDID `00008120-000A75340AC0201E`, paired and available |
| Signing team | `ZF7B8XHJ8P` — "Kayla Nath (Personal Team)", free provisioning (`isFreeProvisioningTeam = 1`) |
| Signing identity | `Apple Development: knath88@icloud.com (M3Q6967MD2)` |
| Bundle identifier | `com.knath88.onlyu` |
| Minimum iOS | 17.0 |
| Project | `Onlyu.xcodeproj`, scheme `Onlyu`, shared scheme committed |

If any of these change (new device, different Apple ID, etc.), update `Onlyu.xcodeproj/project.pbxproj` (`DEVELOPMENT_TEAM`, `PRODUCT_BUNDLE_IDENTIFIER`), `scripts/run-device.sh` (`DEVICE_ID`, `BUNDLE_ID`), and this table.

## Prerequisites on the iPhone

1. **Developer Mode**: Settings → Privacy & Security → Developer Mode → on (restart required). The toggle appears once the device has been connected to Xcode or after installing a development app.
2. **Trust this computer** when prompted on the Mac.
3. The Apple ID (`knath88@icloud.com`) is signed in to Xcode → Settings → Accounts. The personal team is already present (`~/Library/Developer/Xcode/UserData/Provisioning Profiles`).
4. Internet access on the Mac the first time a signing profile is created.

No special entitlements or capabilities are needed: background audio is an Info.plist key (`UIBackgroundModes: audio`) that free teams support, and the app uses no App Groups, push, or iCloud.

## Build and run

### From Xcode

```bash
open Onlyu.xcodeproj
```

Select scheme **Onlyu** and destination **Kayla's iPhone**, then Run (⌘R). The first run may ask to enable Developer Mode on the device, or to trust the developer certificate.

### From the command line

```bash
# 1. Compile check only (no signing, no device needed)
scripts/build.sh

# 2. Build (signed with automatic provisioning) + install + launch on the paired iPhone
scripts/run-device.sh

# install only, then open Onlyu from the home screen
ONLYU_LAUNCH=0 scripts/run-device.sh
```

`devicectl device process launch` starts a Debug build stopped at a debugger entry point
("waiting for the debugger"), so the app can appear frozen until Xcode attaches. For a plain
on-device check, install with `ONLYU_LAUNCH=0` and tap the icon. Debug builds make the web view
inspectable, so the page can be inspected (and its `window.__onlyu*` APIs driven) from Safari's
Develop menu while the phone is unlocked and on the same network.

`run-device.sh` runs, in order:

```bash
xcodebuild -project Onlyu.xcodeproj -scheme Onlyu \
  -destination "platform=iOS,id=00008120-000A75340AC0201E" \
  -configuration Debug -derivedDataPath build \
  -allowProvisioningUpdates build

xcrun devicectl device install app --device 00008120-000A75340AC0201E build/Build/Products/Debug-iphoneos/Onlyu.app
xcrun devicectl device process launch --device 00008120-000A75340AC0201E com.knath88.onlyu
```

Environment overrides: `ONLYU_DEVICE_ID`, `ONLYU_BUNDLE_ID`, `ONLYU_CONFIGURATION=Release`.
`ONLYU_NATIVE_VIDEO_SPIKE=1` compiles in the native video test (TESTING.md §38); install again without it to remove the test.

For everyday use, install the optimized Release build. It turns Web Inspector off, so use the default Debug build when debugging:

```bash
ONLYU_CONFIGURATION=Release scripts/run-device.sh
```

Output: the built app is at `build/Build/Products/<Configuration>-iphoneos/Onlyu.app` (the `build/` directory at the project root is the derived-data path and is git-ignored).

## Free Personal Team: what to expect

- **7-day expiry.** Apps signed with a free team stop launching after 7 days. Re-run `scripts/run-device.sh` (or ⌘R in Xcode) to re-sign for another week; your app data (login, queue) survives re-signing.
- **3 active apps per device.** Installing a fourth sideloaded free-team app removes the oldest. Fine for personal use.
- **No App Store Connect / TestFlight / push / associated domains.** None are needed here.
- **Keep the Mac as the signing source.** Wireless debugging (Xcode → Window → Devices and Simulators → Connect via network) lets Xcode re-sign and install without a cable.
- **Later options if weekly re-signing gets annoying**: a paid Apple Developer account ($99/yr, 1-year profiles, same bundle ID) or an on-device re-signing setup (SideStore/AltStore with its local VPN). Neither is wired up now; the plan assumes the weekly `run-device.sh` routine.

## First-install checklist

1. Device unlocked and on the same Wi-Fi (or USB connected).
2. Run `scripts/run-device.sh`. Expect `** BUILD SUCCEEDED **`, then devicectl output for install and launch.
3. If the app does not open after install: on the iPhone open Settings → General → VPN & Device Management → Developer App → trust `Apple Development: knath88@icloud.com`.
4. If install fails with `The application does not have a valid signature` or a provisioning error: confirm the Apple ID is still signed in to Xcode and the device is online; re-run. `-allowProvisioningUpdates` lets Xcode refresh the profile automatically.
5. The first launch should load `m.youtube.com`. If the screen stays black with no network activity, check the Console output (below) for a missing script resource or content-rule compile error.

## Hidden diagnostics sheet

Three-finger double tap anywhere on the page (added in v0.2.0, Phase 1). It opens a sheet showing:

- App version, content-rule state (`active (8 rules)` or `not loaded`), page-load count, session start time
- Scripts: the six expected modules (including `codec-guard`) with their reported version and install count (green) or `not installed` (red)
- Script stats (once scripts start reporting them in Phase 2+)
- Current URL and the last `navigation` bridge event
- Recent logs (the sheet shows the last 60; the copy holds all of a 300-entry ring buffer)
- **Copy diagnostics** — copies a plain-text snapshot; **Reload** — reloads the page

Use it to confirm script injection worked before reaching for Web Inspector.

## Debugging with Web Inspector

This is the single most useful tool for updating scripts and selector lists.

1. On the iPhone: Settings → Safari → Advanced → **Web Inspector** → on.
2. Connect the iPhone to the Mac (USB or same Wi-Fi with wireless debugging).
3. On the iPhone, open Onlyu and navigate to the page you want to inspect.
4. On the Mac in Safari: Develop → **Kayla's iPhone** → **Onlyu** → the page (e.g. "YouTube"). The Develop menu must be enabled in Safari Settings → Advanced.
5. Use the Console to inspect `window.__onlyuAds`, `window.__onlyuBg`, `ytInitialPlayerResponse` (check whether `adPlacements`/`playerAds` survive), and to try selector changes live before editing the script files.

For the watch page, trigger a video with ads while the inspector is open and look at the player response in Network (filter `player`) and the Console.

### Native logs

`os_log` output from `Support/Log.swift` (subsystem `com.knath88.onlyu`) shows up in **Console.app** with the iPhone selected in the sidebar (filter by process `Onlyu`), or can be collected from the Mac with root:

```bash
sudo /usr/bin/log collect --device-udid 00008120-000A75340AC0201E --last 5m --output onlyu.logarchive
/usr/bin/log show onlyu.logarchive --predicate 'process == "Onlyu"' --info --debug --style compact
```

To see stdout/stderr while attached (for example crash output), launch through devicectl instead of `run-device.sh`:

```bash
xcrun devicectl device process launch --device 00008120-000A75340AC0201E --console --terminate-existing com.knath88.onlyu
```

Xcode 27's `devicectl` has no `device console` subcommand. For bridge traffic the in-app hidden diagnostics sheet is usually faster.

## Editing the project

- The Xcode target uses a **file-system-synchronized group** (`Onlyu/`): any `.swift`, `.js`, `.json`, or `.xcassets` added under `Onlyu/` is included automatically. No `project.pbxproj` edits are needed for new source or resource files.
- New script modules must also be registered in `ScriptLoader.modules` (order matters; see `docs/ARCHITECTURE.md` §4).
- After editing a script, run `scripts/test-scripts.sh` (needs Node 18+, takes ~5 s): it syntax-checks every `Onlyu/Scripts/*.js` and runs all script harnesses under `scripts/tests/` (one per script, plus the queue rules in Swift).
- `Config/Info.plist` is a partial plist merged with generated keys (`GENERATE_INFOPLIST_FILE = YES`). Put only non-generated keys there (currently `UIBackgroundModes` and `ITSAppUsesNonExemptEncryption`).
- Orientation and display-name keys live in the target build settings (`INFOPLIST_KEY_*`).

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| "Untrusted Developer" alert on launch | Certificate not trusted on iPhone | Settings → General → VPN & Device Management → trust developer |
| App launches then closes immediately after ~7 days | Free provisioning expired | Re-run `scripts/run-device.sh` |
| Build fails: no signing certificate / team | Apple ID signed out of Xcode | Xcode → Settings → Accounts → sign in |
| `devicectl` cannot find the device | iPhone locked, asleep, or Wi-Fi dropped | Unlock, reconnect USB, `xcrun devicectl list devices` |
| Black screen on launch | Script resource missing or content-rule JSON invalid | Check device logs for `[Onlyu]` messages; `plutil -lint Config/Info.plist`; re-run `scripts/build.sh` |
| Web Inspector shows no "Onlyu" page | Web Inspector off on iPhone, or page is not inspectable in release | Enable Web Inspector; use the Debug configuration |
| Google says "This browser or app may not be secure" | Web-view sign-in refused | Retry; make sure no custom user agent is set; try a different network |
