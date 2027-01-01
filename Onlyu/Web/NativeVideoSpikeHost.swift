import UIKit
import WebKit

/// Runs the native playback tests started from Diagnostics, and puts their picture under the
/// watch web view. Dormant unless `NativeVideoSpikeFeature` is on (docs/TESTING.md §38, §54).
@MainActor
final class NativeVideoSpikeHost {
    private weak var browser: BrowserController?
    private let diagnostics: DiagnosticsStore
    private let spike: NativeVideoSpike
    #if ONLYU_NATIVE_VIDEO_SPIKE
    private let highResTest: NativeHighResTest
    private let pageDataTest: NativePageDataTest
    #endif

    init(browser: BrowserController, diagnostics: DiagnosticsStore) {
        self.browser = browser
        self.diagnostics = diagnostics
        spike = NativeVideoSpike(webViewProvider: { [weak browser] in browser?.watchWebView }, diagnostics: diagnostics)
        #if ONLYU_NATIVE_VIDEO_SPIKE
        highResTest = NativeHighResTest(diagnostics: diagnostics)
        pageDataTest = NativePageDataTest(browser: browser, diagnostics: diagnostics)
        #endif
        spike.onOverlayChange = { [weak self] active in self?.overlayChanged(active) }
        #if ONLYU_NATIVE_VIDEO_SPIKE
        runHighResTestAtLaunch()
        #endif
    }

    /// Another video is opening, or the watch page closed.
    func watchChanged(_ reason: String) {
        spike.stop(restoreWeb: false, log: reason)
    }

    func refreshOverlayRect() { spike.refreshOverlayRect() }

    /// Makes the watch web view transparent over the native player surface while the spike
    /// runs, and restores the opaque black watch view on stop/fallback.
    private func overlayChanged(_ active: Bool) {
        guard let browser, let wv = browser.watchWebView else { return }
        let surface = spike.surfaceView
        if active {
            if surface.superview !== browser.rootView {
                browser.rootView.insertSubview(surface, belowSubview: wv)
            }
            surface.isHidden = false
            wv.isOpaque = false
            wv.backgroundColor = .clear
            wv.scrollView.isOpaque = false
            wv.scrollView.backgroundColor = .clear
            wv.layer.backgroundColor = UIColor.clear.cgColor
            diagnostics.appendLog(script: "native-video", level: "info", message: "overlay mount: watch view transparent, surface below watch view")
        } else {
            surface.isHidden = true
            surface.removeFromSuperview()
            wv.isOpaque = true
            wv.backgroundColor = .black
            wv.scrollView.isOpaque = true
            wv.scrollView.backgroundColor = .black
            wv.layer.backgroundColor = UIColor.black.cgColor
            diagnostics.appendLog(script: "native-video", level: "info", message: "overlay unmount: watch view restored opaque")
        }
    }

    func handle(_ message: NativeVideoMessage) {
        if message.action == "urlProbe" {
            let url = message.url.flatMap { URL(string: $0) }
            let keys = Self.queryKeys(url)
            let host = url?.host ?? "-"
            let http = message.http ?? 0
            let ok = message.ok == true
            diagnostics.appendLog(
                script: "native-video",
                level: ok ? "info" : "warn",
                message: "page fetch probe result id=\(message.probeId ?? "-") ok=\(ok ? 1 : 0) http=\(http) " +
                    "status=\(message.statusText?.isEmpty == false ? message.statusText! : "-") " +
                    "host=\(host) keys=[\(keys)] bytes=\(message.bytes ?? 0) " +
                    "contentType=\(String((message.contentType ?? "-").prefix(36))) " +
                    "contentRange=\(String((message.contentRange ?? "-").prefix(36)))" +
                    ((message.error?.isEmpty == false) ? " error=\(message.error!)" : "")
            )
            return
        }
        guard message.action == "rect" else { return }
        guard let wv = browser?.watchWebView else { return }
        let viewportW = message.viewportWidth ?? Double(wv.bounds.width)
        let viewportH = message.viewportHeight ?? Double(wv.bounds.height)
        let scaleX = viewportW > 1 ? wv.bounds.width / CGFloat(viewportW) : 1
        let scaleY = viewportH > 1 ? wv.bounds.height / CGFloat(viewportH) : 1
        let x = wv.frame.minX + CGFloat(message.x ?? 0) * scaleX
        let y = wv.frame.minY + CGFloat(message.y ?? 0) * scaleY
        let width = CGFloat(message.width ?? 0) * scaleX
        let height = CGFloat(message.height ?? 0) * scaleY
        guard message.found == true, width > 1, height > 1 else {
            diagnostics.appendLog(script: "native-video", level: "warn",
                                  message: "rect not found video=\(message.videoId ?? "-") viewport=\(Int(viewportW))x\(Int(viewportH))")
            return
        }
        let frame = CGRect(x: x, y: y, width: width, height: height)
        spike.surfaceView.frame = frame
        spike.surfaceView.isHidden = false
        diagnostics.appendLog(script: "native-video", level: "info",
                              message: "rect video=\(message.videoId ?? "-") css=\(Int(message.width ?? 0))x\(Int(message.height ?? 0)) " +
                                  "at(\(Int(message.x ?? 0)),\(Int(message.y ?? 0))) -> root=\(Int(x)),\(Int(y)),\(Int(width)),\(Int(height)) " +
                                  "viewport=\(Int(viewportW))x\(Int(viewportH)) dpr=\(String(format: "%.1f", message.dpr ?? 1))")
    }

    func run(mode: String, videoId: String) {
        guard NativeVideoSpikeFeature.isEnabled else {
            diagnostics.setNativeVideoStatus("dormant (Phase 0 no-go; launch with ONLYU_NATIVE_VIDEO_SPIKE=1)")
            diagnostics.appendLog(script: "native-video", level: "warn",
                                  message: "spike is dormant after Phase 0 no-go (ONLYU_NATIVE_VIDEO_SPIKE=1 enables it)")
            return
        }
        #if ONLYU_NATIVE_VIDEO_SPIKE
        if runHighResTest(mode: mode) { return }
        #endif
        let trim = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let testMode = NativeVideoSpike.TestMode(rawValue: mode) else {
            diagnostics.setNativeVideoStatus("error: unknown mode \(mode)")
            return
        }
        guard let wv = browser?.watchWebView else {
            diagnostics.setNativeVideoStatus("error: open a video first")
            diagnostics.appendLog(script: "native-video", level: "warn",
                                  message: "spike refused: no watch page — open a video before running")
            return
        }
        // Local synthetic clip tests do not resolve YouTube streams, so they only need the
        // watch page as an overlay host (no valid video id required).
        if testMode == .localMuxed || testMode == .localComposition {
            let id = trim.isEmpty ? (browser?.currentWatchVideoId ?? "local") : trim
            let context = NativeVideoSpike.Context(
                videoId: id, apiKey: "", clientVersion: "", visitorData: "", hl: "", gl: "", userAgent: ""
            )
            spike.start(mode: testMode, videoId: id, context: context)
            return
        }
        guard trim.isYouTubeVideoID else {
            diagnostics.setNativeVideoStatus("error: invalid video id")
            diagnostics.appendLog(script: "native-video", level: "warn", message: "spike refused: invalid video id \"\(trim)\"")
            return
        }
        let script = "(function(){try{var n=window.__onlyuNativeVideo;if(!n||!n.context)return '';return JSON.stringify(n.context());}catch(e){return '';}})()"
        wv.evaluateJavaScript(script) { [weak self] result, error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let error {
                    self.diagnostics.setNativeVideoStatus("error: page context failed")
                    self.diagnostics.appendLog(script: "native-video", level: "warn",
                                               message: "spike context failed: \(error.localizedDescription)")
                    return
                }
                let jsonText = result as? String ?? ""
                guard let data = jsonText.data(using: .utf8),
                      let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                    self.diagnostics.setNativeVideoStatus("error: native-video.js not ready")
                    self.diagnostics.appendLog(script: "native-video", level: "warn",
                                               message: "spike refused: window.__onlyuNativeVideo.context() returned empty (page still loading?)")
                    return
                }
                let context = NativeVideoSpike.Context(
                    videoId: dict["videoId"] as? String ?? "",
                    apiKey: dict["apiKey"] as? String ?? "",
                    clientVersion: dict["clientVersion"] as? String ?? "",
                    visitorData: dict["visitorData"] as? String ?? "",
                    hl: dict["hl"] as? String ?? "",
                    gl: dict["gl"] as? String ?? "",
                    userAgent: dict["userAgent"] as? String ?? "",
                    loggedIn: Self.describeJSONScalar(dict["loggedIn"]),
                    sessionIndex: Self.describeJSONScalar(dict["sessionIndex"]),
                    pageContext: dict["pageContext"] as? [String: Any],
                    pageFormats: dict["pageFormats"] as? [String: Any]
                )
                if let pageId = dict["videoId"] as? String, !pageId.isEmpty,
                   !trim.isEmpty, pageId != trim {
                    self.diagnostics.appendLog(script: "native-video", level: "warn",
                                               message: "spike requested video=\(trim) but page video=\(pageId) (overlay will use page rect)")
                }
                self.spike.start(mode: testMode, videoId: trim, context: context)
            }
        }
    }

    func stop() {
        #if ONLYU_NATIVE_VIDEO_SPIKE
        if pageDataTest.isRunning { return pageDataTest.stop() }
        if highResTest.isRunning {
            highResTest.stop()
            return
        }
        #endif
        spike.stop(restoreWeb: true, log: "ui-stop")
    }

    #if ONLYU_NATIVE_VIDEO_SPIKE
    /// For the simulator, where Diagnostics can't be opened: `ONLYU_HIGHRES_TEST` is a mode below,
    /// or "play:<video id>@<seconds>,<video id>…" to open the first and queue the rest.
    /// `ONLYU_HIGHRES_NEXT` presses next after that many seconds. `ONLYU_HIGHRES_SECONDS` shortens Test V.
    private func runHighResTestAtLaunch() {
        guard let mode = ProcessInfo.processInfo.environment["ONLYU_HIGHRES_TEST"] else { return }
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            if mode.hasPrefix("play:") {
                let videos = mode.dropFirst("play:".count).split(separator: ",").map { $0.split(separator: "@").map(String.init) }
                guard let browser = self?.browser, let first = videos.first, let id = first.first else { return }
                browser.openWatch(videoId: id, href: first.count > 1 ? "/watch?v=\(id)&t=\(first[1])" : nil, source: "highres-test")
                for video in videos.dropFirst() {
                    let info = ["videoId": video[0], "title": video[0]]
                    if let command = QueueCommand(dictionary: ["action": "addLast", "video": info]) { browser.onQueueAdd?(command) }
                }
                guard let wait = ProcessInfo.processInfo.environment["ONLYU_HIGHRES_NEXT"].flatMap(Double.init) else { return }
                try? await Task.sleep(for: .seconds(wait))
                browser.remoteNext()
            } else {
                _ = self?.runHighResTest(mode: mode)
            }
        }
    }

    /// Tests V and W. False if `mode` is another test's.
    private func runHighResTest(mode: String) -> Bool {
        let seconds = ProcessInfo.processInfo.environment["ONLYU_HIGHRES_SECONDS"].flatMap(Int.init)
        if mode.hasPrefix("pagedata") {
            let videos = mode.dropFirst("pagedata:".count).split(separator: ",").map(String.init)
            pageDataTest.start(videos.isEmpty ? NativePageDataTest.videos : videos)
            return true
        }
        guard mode.hasPrefix("clips:") else { return false }
        guard browser?.watchPresentation == .hidden else {
            diagnostics.setNativeVideoStatus("Test V: close the video first")
            return true
        }
        highResTest.startClips(mode.dropFirst("clips:".count).split(separator: ",").map(String.init),
                               seconds: seconds ?? 288)
        return true
    }
    #endif

    private static func queryKeys(_ url: URL?) -> String {
        guard let url,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems, !items.isEmpty else { return "-" }
        return items.map(\.name).sorted().joined(separator: ",")
    }

    private static func describeJSONScalar(_ value: Any?) -> String {
        guard let value else { return "-" }
        if let flag = value as? Bool { return flag ? "true" : "false" }
        if let number = value as? NSNumber { return number.stringValue }
        if let text = value as? String, !text.isEmpty { return text }
        return "-"
    }
}
