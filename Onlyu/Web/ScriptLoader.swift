import Foundation
import WebKit

/// Loads the bundled injected scripts as WKUserScripts in a fixed order.
/// Spec: docs/USERSCRIPTS.md. Order and injection times: docs/ARCHITECTURE.md §4.
struct ScriptLoader {
    struct Module {
        let name: String
        let injectionTime: WKUserScriptInjectionTime
        let forMainFrameOnly: Bool
    }

    /// Order matters: adblock and background hooks must be installed before the page's
    /// own scripts run. Scripts are injected into the page world (WKUserScript default)
    /// so they can patch the page's `fetch`, `JSON`, and `ytInitialPlayerResponse`.
    /// `native-video` is a dormant Phase 0 spike: only injected with ONLYU_NATIVE_VIDEO_SPIKE=1.
    static let baseModules: [Module] = [
        // First: later scripts register their repeating timers with it (`window.__onlyuPage`).
        Module(name: "page-idle", injectionTime: .atDocumentStart, forMainFrameOnly: true),
        // Must run before YouTube's player scripts probe codec support.
        Module(name: "codec-guard", injectionTime: .atDocumentStart, forMainFrameOnly: false),
        Module(name: "adblock", injectionTime: .atDocumentStart, forMainFrameOnly: false),
        Module(name: "background", injectionTime: .atDocumentStart, forMainFrameOnly: false),
        Module(name: "watch-audio-gate", injectionTime: .atDocumentStart, forMainFrameOnly: true),
        // Feasibility spike (native AVPlayer handoff): captures YouTube's audio stream URL and
        // reports playback state to NativeAudioHandoff.swift (top frame, watch role only).
        // The earlier audio-handoff.js MSE mirroring spike is disabled (file kept for reference).
        Module(name: "native-audio", injectionTime: .atDocumentStart, forMainFrameOnly: true),
        Module(name: "fullscreen", injectionTime: .atDocumentStart, forMainFrameOnly: false),
        Module(name: "ui-cleanup", injectionTime: .atDocumentEnd, forMainFrameOnly: false),
        // Reports when YouTube's header scrolls away, for the blur behind the status bar.
        Module(name: "top-bar", injectionTime: .atDocumentEnd, forMainFrameOnly: true),
        Module(name: "queue-bridge", injectionTime: .atDocumentEnd, forMainFrameOnly: false),
        // Long-lived watch document lifecycle: SPA navigation, readiness stages, autoplay,
        // and hidden-page silence (`window.__onlyuWatch`, watch role only).
        Module(name: "watch-lifecycle", injectionTime: .atDocumentEnd, forMainFrameOnly: true),
        // Miniplayer: page-side card + top-left chevron button (`window.__onlyuMini`, top frame only).
        Module(name: "miniplayer", injectionTime: .atDocumentEnd, forMainFrameOnly: true),
        // Optional native player: its button and the hand-over (`window.__onlyuNativePlayer`).
        Module(name: "native-player", injectionTime: .atDocumentEnd, forMainFrameOnly: true),
        // Stage 2 router: browse /watch taps → openWatch; watch back → watchExit (top frame only).
        Module(name: "watch-router", injectionTime: .atDocumentEnd, forMainFrameOnly: true),
        // Native bottom tab bar support: hide YouTube's pivot bar, report tab/avatar state,
        // select tabs through YouTube's own click handler (top frame only).
        Module(name: "tab-bar", injectionTime: .atDocumentEnd, forMainFrameOnly: true),
    ]

    static var modules: [Module] {
        var list = baseModules
        if NativeVideoSpikeFeature.isEnabled {
            // Dormant Phase 0 native AVPlayer video spike (hybrid): player rect + native-overlay
            // mode (`window.__onlyuNativeVideo`, top frame only, watch role).
            let module = Module(name: "native-video", injectionTime: .atDocumentEnd, forMainFrameOnly: true)
            if let index = list.firstIndex(where: { $0.name == "miniplayer" }) {
                list.insert(module, at: index)
            } else {
                list.append(module)
            }
        }
        if NativeHighResPlayback.isSupported {
            // Before the page's own scripts, so every media buffer is seen from the start.
            list.insert(Module(name: "media-tap", injectionTime: .atDocumentStart, forMainFrameOnly: true), at: 0)
        }
        return list
    }

    func makeUserScripts() -> [WKUserScript] {
        Self.modules.compactMap { module in
            guard let source = Self.source(named: module.name) else {
                NSLog("[Onlyu] script resource missing: \(module.name).js")
                return nil
            }
            return WKUserScript(
                source: source,
                injectionTime: module.injectionTime,
                forMainFrameOnly: module.forMainFrameOnly
            )
        }
    }

    private static func source(named name: String) -> String? {
        guard let url = Bundle.main.url(forResource: name, withExtension: "js") else { return nil }
        return try? String(contentsOf: url, encoding: .utf8)
    }
}
