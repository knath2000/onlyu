import Foundation
import WebKit

/// Factory for the single web-view configuration. These settings are fixed decisions;
/// see docs/ARCHITECTURE.md §3 before changing any of them.
enum WebViewConfigurationBuilder {
    /// Name of the JS ⇄ Swift message handler channel (docs/ARCHITECTURE.md §5).
    static let bridgeName = "onlyu"

    /// Codec entries that may only be used when the system has a hardware decoder.
    ///
    /// WebKit compares the FourCC before the first `.` in each `codecs` parameter, so `vp09`
    /// also covers `vp09.00.51.08`, and `av01` covers `av01.0.12M.08`. Both the RFC 6381
    /// spelling and the short form YouTube sometimes probes are listed.
    ///
    /// VP9 is deliberately not listed (v0.8.0): WebKit on iOS only accepts VP9 when its
    /// hardware decoder is registered, and it reports 4K60 VP9 as `powerEfficient` on the
    /// iPhone 14 Pro. Requiring hardware decode for VP9 only helped YouTube drop it.
    private static let hardwareOnlyCodecs = ["av01", "av1"]

    /// `role` is "browse" for the persistent home web view or "watch" for the video web view;
    /// `watch-router.js` reads it from `window.__onlyuRole`.
    static func makeConfiguration(scriptLoader: ScriptLoader, role: String = "browse") -> WKWebViewConfiguration {
        let configuration = WKWebViewConfiguration()

        // Persistent cookies and storage: keeps the Google sign-in across launches.
        configuration.websiteDataStore = .default()

        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.allowsInlineMediaPlayback = true
        // Scripts must be able to call play() without a user gesture (autoplay, background resume).
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.allowsPictureInPictureMediaPlayback = true
        configuration.preferences.isElementFullscreenEnabled = true

        // High-resolution YouTube formats are VP9 or AV1, and YouTube encodes no H.264 above
        // 1080p. WebKit's VP9 decoder already requires the iOS hardware decoder (it reports
        // 4K60 VP9 as powerEfficient on the iPhone 14 Pro), so 2K/4K VP9 is left alone.
        // AV1 is hardware-decoded only from A17 Pro on; elsewhere WebKit itself answers false,
        // and this policy keeps it false even if a future WebKit grows a software decoder:
        // software AV1 is the stutter this policy exists to prevent.
        //
        // This is a private WKWebViewConfiguration property. It is set defensively: if a
        // future WebKit build removes it, `codec-guard.js` applies a JavaScript fallback.
        // Personal-use tradeoff, documented in docs/ARCHITECTURE.md §3 and docs/PLAN.md D10.
        let hardwareDecodeRequired = requireHardwareDecode(for: configuration)
        addRoleScript(to: configuration, role: role)
        addMediaPolicyScript(to: configuration, hardwareDecodeRequired: hardwareDecodeRequired)

        // Deliberately no `applicationNameForUserAgent`: Google refuses sign-in from
        // web views that identify themselves as embedded apps.

        for script in scriptLoader.makeUserScripts() {
            configuration.userContentController.addUserScript(script)
        }

        return configuration
    }

    /// Sets WebKit's private `_mediaContentTypesRequiringHardwareSupport` list and turns off
    /// its software fallback. Returns whether the native policy was applied.
    ///
    /// The keys are passed without the leading underscore because that is how KVC finds the
    /// private `_setMediaContentTypesRequiringHardwareSupport:` /
    /// `_setAllowMediaContentTypesRequiringHardwareSupportAsFallback:` accessors.
    @discardableResult
    private static func requireHardwareDecode(for configuration: WKWebViewConfiguration) -> Bool {
        let setter = NSSelectorFromString("_setMediaContentTypesRequiringHardwareSupport:")
        guard configuration.responds(to: setter) else { return false }

        let getter = NSSelectorFromString("_mediaContentTypesRequiringHardwareSupport")
        let current = configuration.responds(to: getter)
            ? (configuration.value(forKey: "mediaContentTypesRequiringHardwareSupport") as? String ?? "")
            : ""

        var types = current
        var existing = Set(types.split(separator: ":").map(String.init))
        for codec in hardwareOnlyCodecs {
            let entry = "video/mp4;codecs=\(codec)"
            guard !existing.contains(entry) else { continue }
            if !types.isEmpty { types += ":" }
            types += entry
            existing.insert(entry)
        }

        guard !types.isEmpty else { return false }
        configuration.setValue(types, forKey: "mediaContentTypesRequiringHardwareSupport")

        // Do not let WebKit fall back to software decode for direct <video src> / blob loads.
        // MSE format selection is already gated by MediaSource.isTypeSupported.
        let fallbackSetter = NSSelectorFromString("_setAllowMediaContentTypesRequiringHardwareSupportAsFallback:")
        if configuration.responds(to: fallbackSetter) {
            configuration.setValue(false, forKey: "allowMediaContentTypesRequiringHardwareSupportAsFallback")
        }

        // Verify the private setter took effect when the getter is available.
        if configuration.responds(to: getter),
           let applied = configuration.value(forKey: "mediaContentTypesRequiringHardwareSupport") as? String {
            return applied.contains("av01")
        }
        return true
    }

    /// Tells `watch-router.js` which web view it is running in (Stage 2 dual-webview shell).
    /// Also exposes the native-audio spike kill switch (`ONLYU_DISABLE_NATIVE_AUDIO=1` launch
    /// environment variable) for isolating audio-session interference on device.
    private static func addRoleScript(to configuration: WKWebViewConfiguration, role: String) {
        let safeRole = role == "watch" ? "watch" : "browse"
        let disableNativeAudio = ProcessInfo.processInfo.environment["ONLYU_DISABLE_NATIVE_AUDIO"] == "1"
        let flag = disableNativeAudio ? "true" : "false"
        let watchPerf = ProcessInfo.processInfo.environment["ONLYU_WATCH_PERF"] == "1"
        let perfFlag = watchPerf ? "true" : "false"
        configuration.userContentController.addUserScript(WKUserScript(
            source: "window.__onlyuRole = \"\(safeRole)\"; window.__onlyuDisableNativeAudio = \(flag); window.__onlyuWatchPerf = \(perfFlag);",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
    }

    /// Tells `codec-guard.js` whether WebKit is already enforcing the policy, so the script
    /// only applies its JS fallback when the private setting was unavailable.
    private static func addMediaPolicyScript(
        to configuration: WKWebViewConfiguration,
        hardwareDecodeRequired: Bool
    ) {
        let source = """
        window.__onlyuMediaPolicy = {
          version: 1,
          hardwareDecodeRequired: \(hardwareDecodeRequired ? "true" : "false")
        };
        """
        configuration.userContentController.addUserScript(WKUserScript(
            source: source,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        ))
    }
}
