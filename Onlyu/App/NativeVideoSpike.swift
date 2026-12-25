import AVFoundation
import Foundation
import UIKit
import WebKit

/// Phase 0 native-video spike is DORMANT after the device no-go (2026-12-21): YouTube's page
/// response is SABR-only for adaptive formats and the only direct muxed URL returns 403 even
/// with page cookies and from inside the page. The code is kept for reference and only becomes
/// active when the app is launched with `ONLYU_NATIVE_VIDEO_SPIKE=1` (env var), or built with
/// the `ONLYU_NATIVE_VIDEO_SPIKE` compile condition (`scripts/run-device.sh` adds it), so the
/// test stays available when the app is opened from the home screen.
///
/// HLS was not part of that no-go: `hls` asks for an HLS manifest instead of direct files.
enum NativeVideoSpikeFeature {
    static var isEnabled: Bool {
        #if ONLYU_NATIVE_VIDEO_SPIKE
        return true
        #else
        return ProcessInfo.processInfo.environment["ONLYU_NATIVE_VIDEO_SPIKE"] == "1"
        #endif
    }

    /// True while the HLS test player is installed, so lock/unlock handling leaves it alone.
    @MainActor static var isHLSPlayerActive = false
}

/// Phase 0 feasibility spike: native AVPlayer video playback for the hybrid watch screen.
///
/// This is a flag-free, diagnostics-triggered spike (no user-facing behavior change):
///  - `probe` logs every direct audio/video/muxed format offered by the alternate InnerTube
///    clients and probes which URLs respond;
///  - `muxed` plays the best direct progressive MP4 (H.264 + AAC) in a native AVPlayerLayer;
///  - `adaptive` combines the best H.264 video-only MP4 with the best AAC audio-only MP4 in
///    an AVMutableComposition and plays it;
///  - `both` runs muxed then adaptive for a short measured window each.
///
/// The native layer sits UNDER the transparent watch WKWebView; `native-video.js` hides the
/// web video pixels and reports the exact player rect. On stop/failure the page restores the
/// web video in the same place. The audio-only handoff (`NativeAudioHandoff`) stands down
/// while `window.__onlyuNativeVideoActive` is set.
@MainActor
final class NativeVideoSpike {

    enum TestMode: String {
        case probe
        case muxed
        case adaptive
        case both
        case localMuxed = "local-muxed"
        case localComposition = "local-composition"
        case hls
    }

    struct Context {
        let videoId: String
        let apiKey: String
        let clientVersion: String
        let visitorData: String
        let hl: String
        let gl: String
        let userAgent: String
        var loggedIn: String = "?"
        var sessionIndex: String = "-"
        var pageContext: [String: Any]? = nil
        var pageFormats: [String: Any]? = nil
    }

    private final class SurfaceView: UIView {
        var onLayout: (() -> Void)?
        override func layoutSubviews() {
            super.layoutSubviews()
            onLayout?()
        }
    }

    private let webViewProvider: () -> WKWebView?
    private let diagnostics: DiagnosticsStore
    private let surface = SurfaceView()

    var surfaceView: UIView { surface }
    /// Told when the native overlay is mounted/unmounted: BrowserController makes the watch
    /// web view transparent and places `surfaceView` below it while active.
    var onOverlayChange: ((Bool) -> Void)?

    private var overlayActive = false
    private var runTask: Task<Void, Never>?
    private var tickTask: Task<Void, Never>?

    private var player: AVPlayer?
    private var item: AVPlayerItem?
    private var playerLayer: AVPlayerLayer?
    private var statusObservation: NSKeyValueObservation?
    private var tcsObservation: NSKeyValueObservation?
    private var endObserver: NSObjectProtocol?
    private var failObserver: NSObjectProtocol?
    private var stallObserver: NSObjectProtocol?
    private var errorLogObserver: NSObjectProtocol?
    private var backgroundObservers: [NSObjectProtocol] = []

    /// No cookie, credential or cache storage: the HLS request carries client headers only.
    private let cookielessSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 12
        config.timeoutIntervalForResource = 20
        return URLSession(configuration: config)
    }()

    private let altSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 12
        config.timeoutIntervalForResource = 20
        return URLSession(configuration: config)
    }()

    init(webViewProvider: @escaping () -> WKWebView?, diagnostics: DiagnosticsStore) {
        self.webViewProvider = webViewProvider
        self.diagnostics = diagnostics
        surface.onLayout = { [weak self] in
            self?.playerLayer?.frame = self?.surface.bounds ?? .zero
        }
        surface.isHidden = true
        surface.backgroundColor = .black
    }

    // MARK: Public control

    func start(mode: TestMode, videoId: String, context: Context) {
        runTask?.cancel()
        runTask = nil
        removePlayerOnly()
        setStatus("starting \(mode.rawValue) video=\(videoId)")
        log("spike start mode=\(mode.rawValue) video=\(videoId) key=\(context.apiKey.isEmpty ? 0 : 1) " +
            "visitor=\(context.visitorData.isEmpty ? 0 : 1) hl=\(context.hl) gl=\(context.gl) " +
            "pageVideo=\(context.videoId.isEmpty ? "-" : context.videoId)")
        runTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.run(mode: mode, videoId: videoId, context: context)
        }
    }

    func stop(restoreWeb: Bool = true, log reason: String = "stop") {
        runTask?.cancel()
        runTask = nil
        tickTask?.cancel()
        tickTask = nil
        removePlayerOnly()
        if overlayActive {
            overlayActive = false
            evaluatePage("(function(){try{var n=window.__onlyuNativeVideo;" +
                "if(n&&n.exitOverlay)n.exitOverlay(\(restoreWeb ? "true" : "false"));}catch(e){}})()")
            onOverlayChange?(false)
        }
        PlaybackAudioSession.restoreForeground()
        setStatus("idle (stopped: \(reason))")
        log("spike stop reason=\(reason) restoreWeb=\(restoreWeb ? 1 : 0)")
    }

    /// Re-query the page rect after rotation/layout changes while the overlay is active.
    func refreshOverlayRect() {
        guard overlayActive else { return }
        evaluatePage("(function(){try{var n=window.__onlyuNativeVideo;" +
            "if(n&&n.reportRect)n.reportRect();}catch(e){}})()")
    }

    private func setStatus(_ status: String) {
        diagnostics.setNativeVideoStatus(status)
    }

    private func log(_ message: String, level: String = "info") {
        diagnostics.appendLog(script: "native-video", level: level, message: message)
    }

    private func evaluatePage(_ script: String) {
        guard let wv = webViewProvider() else { return }
        wv.evaluateJavaScript(script) { _, error in
            if let error {
                Log.pip.error("native video js failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    // MARK: Run

    private func run(mode: TestMode, videoId: String, context: Context) async {
        do {
            if mode == .localMuxed || mode == .localComposition {
                await runLocal(mode: mode, videoId: videoId)
                return
            }
            if mode == .hls {
                try await runHLS(videoId: videoId, context: context)
                return
            }
            setStatus("resolving \(videoId) (\(mode.rawValue))")
            let resolved = try await resolve(videoId: videoId, context: context)
            if Task.isCancelled { return }
            log("resolved video=\(videoId) muxed=\(resolved.muxed.count) videoAvc=\(resolved.video.count) " +
                "audioMp4=\(resolved.audio.count) serverAbrClients=\(resolved.serverAbrClients) " +
                "okClients=\(resolved.okClients)/\(altClients.count)")

            switch mode {
            case .probe:
                let selection = await selectStreams(resolved)
                if Task.isCancelled { return }
                log("probe result video=\(videoId) muxed=\(selection.muxed?.format.itag ?? 0) " +
                    "videoAvc=\(selection.video?.format.itag ?? 0) audioMp4=\(selection.audio?.format.itag ?? 0) " +
                    "videoDims=\(selection.video.map { "\($0.format.width)x\($0.format.height)" } ?? "-")")
                setStatus("probe done video=\(videoId) " +
                    "muxed=\(selection.muxed.map { String($0.format.itag) } ?? "-") " +
                    "avc=\(selection.video.map { String($0.format.itag) } ?? "-")/" +
                    "\(selection.audio.map { String($0.format.itag) } ?? "-")")
                return
            case .muxed:
                let selection = await selectStreams(resolved, needMuxed: true, needAdaptive: false)
                if Task.isCancelled { return }
                guard let muxed = selection.muxed else {
                    log("muxed: no playable direct muxed MP4 for video=\(videoId)", level: "warn")
                    stop(restoreWeb: true, log: "no-muxed")
                    return
                }
                if !(await enterOverlayIfNeeded()) { stop(restoreWeb: true, log: "no-overlay"); return }
                let ok = await playUntilStopped(stream: muxed, label: "muxed", videoId: videoId)
                if Task.isCancelled { return }
                stop(restoreWeb: true, log: ok ? "ended" : "failed")
                return
            case .adaptive:
                let selection = await selectStreams(resolved, needMuxed: false, needAdaptive: true)
                if Task.isCancelled { return }
                guard let video = selection.video, let audio = selection.audio else {
                    log("adaptive: no playable H.264 video + AAC audio pair for video=\(videoId)", level: "warn")
                    stop(restoreWeb: true, log: "no-adaptive")
                    return
                }
                if !(await enterOverlayIfNeeded()) { stop(restoreWeb: true, log: "no-overlay"); return }
                let ok = await playUntilStopped(videoStream: video, audioStream: audio, label: "adaptive", videoId: videoId)
                if Task.isCancelled { return }
                stop(restoreWeb: true, log: ok ? "ended" : "failed")
                return
            case .both:
                let selection = await selectStreams(resolved)
                if Task.isCancelled { return }
                if !(await enterOverlayIfNeeded()) { stop(restoreWeb: true, log: "no-overlay"); return }
                if let muxed = selection.muxed {
                    _ = await playFor(seconds: 15, stream: muxed, label: "both-A-muxed", videoId: videoId)
                } else {
                    log("both: A skipped (no muxed candidate)", level: "warn")
                }
                if Task.isCancelled { return }
                if let video = selection.video, let audio = selection.audio {
                    _ = await playFor(seconds: 15, videoStream: video, audioStream: audio, label: "both-B-adaptive", videoId: videoId)
                } else {
                    log("both: B skipped (no adaptive pair)", level: "warn")
                }
                if Task.isCancelled { return }
                stop(restoreWeb: true, log: "both-done")
                return
            case .localMuxed, .localComposition, .hls:
                return
            }
        } catch {
            if Task.isCancelled { return }
            log("spike error mode=\(mode.rawValue): \(Self.describeError(error))", level: "error")
            stop(restoreWeb: true, log: "error")
        }
    }

    // MARK: HLS

    /// Test H: one `IOS_PRODUCER` request, then its HLS manifest in AVPlayer. No retries and
    /// no other client; any refusal or failure restores the web player.
    private func runHLS(videoId: String, context: Context) async throws {
        let startedAt = Date()
        setStatus("hls: requesting \(videoId)")
        guard let manifest = try await requestHLSManifest(videoId: videoId, context: context) else {
            if !Task.isCancelled { stop(restoreWeb: true, log: "hls-refused") }
            return
        }
        if Task.isCancelled { return }
        guard await enterOverlayIfNeeded() else {
            stop(restoreWeb: true, log: "no-overlay")
            return
        }
        if Task.isCancelled { return }
        let playerAt = Date()
        installPlayer(item: AVPlayerItem(asset: makeAsset(url: manifest, headers: nil)), label: "hls")
        keepPlayingInBackground()
        NativeVideoSpikeFeature.isHLSPlayerActive = true
        var ok = await waitReady(label: "hls", timeout: 14)
        if Task.isCancelled { return }
        if ok {
            beginPlayback(label: "hls")
            ok = await waitFirstFrame(startedAt: startedAt, playerAt: playerAt)
        }
        if Task.isCancelled { return }
        if ok {
            // Long enough for a 2 minute lock in the middle of the test.
            ok = await monitorUntilEndedOrCancelled(label: "hls", videoId: videoId, window: 900)
        }
        if Task.isCancelled { return }
        stop(restoreWeb: true, log: ok ? "hls-done" : "hls-failed")
    }

    private func requestHLSManifest(videoId: String, context: Context) async throws -> URL? {
        guard let client = altClients.first(where: { $0.name == "IOS_PRODUCER" }),
              let url = URL(string: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false") else {
            throw URLError(.badURL)
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "context": ["client": client.context(hl: context.hl, gl: context.gl, visitorData: nil)],
            "videoId": videoId,
            "contentCheckOk": true,
            "racyCheckOk": true
        ] as [String: Any])
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(client.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue(client.clientId, forHTTPHeaderField: "X-YouTube-Client-Name")
        request.setValue(client.version, forHTTPHeaderField: "X-YouTube-Client-Version")

        let (data, response) = try await cookielessSession.data(for: request)
        let http = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let playability = json?["playabilityStatus"] as? [String: Any]
        let status = playability?["status"] as? String ?? "?"
        let reason = String((playability?["reason"] as? String ?? "-").prefix(120))
        let streaming = json?["streamingData"] as? [String: Any]
        let manifest = (streaming?["hlsManifestUrl"] as? String).flatMap { URL(string: $0) }
        let playable = http == 200 && status == "OK" && manifest != nil
        log("hls response video=\(videoId) client=\(client.name) http=\(http) status=\(status) " +
            "hls=\(manifest != nil ? 1 : 0) reason=\(reason)", level: playable ? "info" : "warn")
        if !playable { setStatus("hls refused: http=\(http) \(status)") }
        return playable ? manifest : nil
    }

    private func waitFirstFrame(startedAt: Date, playerAt: Date) async -> Bool {
        let deadline = Date().addingTimeInterval(15)
        while Date() < deadline {
            if Task.isCancelled { return false }
            guard let item, let player, let playerLayer, item.status != .failed else { break }
            if playerLayer.isReadyForDisplay, player.currentTime().seconds > 0.05 {
                log("hls first frame afterTap=\(String(format: "%.2f", Date().timeIntervalSince(startedAt)))s " +
                    "afterPlayer=\(String(format: "%.2f", Date().timeIntervalSince(playerAt)))s " +
                    "size=\(Self.sizeText(item.presentationSize))")
                return true
            }
            try? await Task.sleep(for: .milliseconds(50))
        }
        log("hls no first frame", level: "error")
        return false
    }

    /// iOS pauses a video player that is still attached to a layer when the app leaves the
    /// screen, so detach it for the lock and attach it again on return.
    private func keepPlayingInBackground() {
        player?.audiovisualBackgroundPlaybackPolicy = .continuesIfPossible
        let center = NotificationCenter.default
        backgroundObservers = [
            center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.playerLayer?.player = nil
                    self?.log("hls entered background")
                }
            },
            center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.playerLayer?.player = self.player
                    self.log("hls returning to foreground")
                    self.logSnapshot(label: "hls")
                }
            }
        ]
    }

    // MARK: Overlay

    private func enterOverlayIfNeeded() async -> Bool {
        if overlayActive { return true }
        guard let wv = webViewProvider() else {
            log("cannot enter overlay: no watch web view", level: "warn")
            return false
        }
        let script = "(function(){try{var n=window.__onlyuNativeVideo;" +
            "if(!n||!n.spike||!n.enterOverlay)return 'missing';return n.enterOverlay()?'ok':'failed';}catch(e){return 'error:'+e;}})()"
        do {
            let result = try await wv.evaluateJavaScript(script)
            let text = String(describing: result ?? "-")
            guard text == "ok" else {
                log("overlay enter script returned \(text)", level: "warn")
                return false
            }
        } catch {
            log("overlay enter script failed: \(error.localizedDescription)", level: "warn")
            return false
        }
        overlayActive = true
        onOverlayChange?(true)
        _ = try? await wv.evaluateJavaScript("(function(){try{var n=window.__onlyuNativeVideo;if(n&&n.reportRect)n.reportRect();}catch(e){}})()")
        try? await Task.sleep(for: .milliseconds(180))
        return true
    }

    // MARK: Format resolution

    private struct AltClient {
        let name: String
        let version: String
        let clientId: String
        let apiKey: String
        let userAgent: String
        let extra: [String: Any]

        func context(hl: String?, gl: String?, visitorData: String?) -> [String: Any] {
            var client: [String: Any] = [
                "clientName": name,
                "clientVersion": version,
                "userAgent": userAgent
            ]
            for (key, value) in extra { client[key] = value }
            if let hl, !hl.isEmpty { client["hl"] = hl }
            if let gl, !gl.isEmpty { client["gl"] = gl }
            if let visitorData, !visitorData.isEmpty { client["visitorData"] = visitorData }
            return client
        }
    }

    private let altClients: [AltClient] = [
        // Phase 0.1: WEB uses the page's own full INNERTUBE_CONTEXT (client name/version,
        // visitor data, screen, user) so it matches the request the page itself just made.
        AltClient(
            name: "WEB",
            version: "2.20260708.00.00",
            clientId: "1",
            apiKey: "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8",
            userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
            extra: [:]
        ),
        AltClient(
            name: "MWEB",
            version: "2.20260708.01.00",
            clientId: "2",
            apiKey: "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8",
            userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
            extra: ["clientFormFactor": "MOBILE"]
        ),
        AltClient(
            name: "IOS_PRODUCER",
            version: "0.147.945",
            clientId: "92",
            apiKey: "",
            userAgent: "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
            extra: [
                "deviceMake": "Apple",
                "deviceModel": "iPhone16,2",
                "osName": "iPhone",
                "osVersion": "18.3.2.22D82"
            ]
        ),
        AltClient(
            name: "ANDROID_VR",
            version: "1.65.10",
            clientId: "28",
            apiKey: "AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w",
            userAgent: "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
            extra: [
                "deviceMake": "Oculus",
                "deviceModel": "Quest 3",
                "androidSdkVersion": 32,
                "osName": "Android",
                "osVersion": "12L"
            ]
        ),
        AltClient(
            name: "VISIONOS",
            version: "1.02",
            clientId: "101",
            apiKey: "",
            userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
            extra: [
                "deviceMake": "Apple",
                "deviceModel": "RealityDevice17,1",
                "osName": "visionOS",
                "osVersion": "26.5.23O471"
            ]
        ),
        AltClient(
            name: "ANDROID",
            version: "21.26.364",
            clientId: "3",
            apiKey: "AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w",
            userAgent: "com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip",
            extra: ["androidSdkVersion": 30, "osName": "Android", "osVersion": "11"]
        ),
        AltClient(
            name: "IOS",
            version: "21.26.4",
            clientId: "5",
            apiKey: "AIzaSyB-63vPrdThhKuerbB2N_l7Kwwcxj6yUAc",
            userAgent: "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
            extra: [
                "deviceMake": "Apple",
                "deviceModel": "iPhone16,2",
                "osName": "iPhone",
                "osVersion": "18.3.2.22D82"
            ]
        ),
        AltClient(
            name: "WEB_EMBEDDED_PLAYER",
            version: "2.20260708.00.00",
            clientId: "56",
            apiKey: "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8",
            userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.5 Safari/605.1.15",
            extra: [:]
        ),
        AltClient(
            name: "TVHTML5",
            version: "7.20260707.07.00",
            clientId: "7",
            apiKey: "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8",
            userAgent: "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/25.lts.30.1034943-gold (unlike Gecko), Unknown_TV_Unknown_0/Unknown (Unknown, Unknown)",
            extra: [:]
        ),
        AltClient(
            name: "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
            version: "2.0",
            clientId: "85",
            apiKey: "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8",
            userAgent: "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/25.lts.30.1034943-gold (unlike Gecko), Unknown_TV_Unknown_0/Unknown (Unknown, Unknown)",
            extra: [:]
        ),
        AltClient(
            name: "ANDROID_TESTSUITE",
            version: "1.9",
            clientId: "30",
            apiKey: "AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w",
            userAgent: "com.google.android.youtube/1.9 (Linux; U; Android 11) gzip",
            extra: ["androidSdkVersion": 30, "osName": "Android", "osVersion": "11"]
        )
    ]

    private struct Format {
        let client: String
        let userAgent: String
        let itag: Int
        let mimeType: String
        let codecs: String
        let bitrate: Int
        let width: Int
        let height: Int
        let fps: Int
        let qualityLabel: String
        let url: String
        let signatureCipher: String
        let hasN: Bool
        let kind: String

        var hasDirectURL: Bool { !url.isEmpty && signatureCipher.isEmpty }
        var shortMime: String { String(mimeType.split(separator: ";").first ?? "") }
        var summary: String {
            "\(itag):\(shortMime):\(codecs):\(bitrate):\(width)x\(height)@\(fps)" +
            ":url=\(url.isEmpty ? 0 : 1):sig=\(signatureCipher.isEmpty ? 0 : 1):n=\(hasN ? 1 : 0)"
        }
    }

    private struct Resolved {
        var muxed: [Format]
        var video: [Format]
        var audio: [Format]
        var okClients: Int
        var serverAbrClients: Int
        var cookieHeader: String?
    }

    private struct Stream {
        let format: Format
        let url: URL
        let headers: [String: String]?
        let label: String
    }

    private struct Selection {
        let muxed: Stream?
        let video: Stream?
        let audio: Stream?
    }

    private func resolve(videoId: String, context: Context) async throws -> Resolved {
        let cookie = await youtubeCookieHeader()
        let cookieHeader = cookie.header
        log("cookie check total=\(cookie.total) relevant=\(cookie.relevant) headerBytes=\(cookieHeader?.count ?? 0) " +
            "domains=\(cookie.domains.prefix(8).joined(separator: ",")) " +
            "pageLoggedIn=\(context.loggedIn) sessionIndex=\(context.sessionIndex)")
        let keysFromPage = context.apiKey.isEmpty ? nil : context.apiKey
        var muxed: [Format] = []
        var video: [Format] = []
        var audio: [Format] = []
        var okClients = 0
        var serverAbrClients = 0

        // Phase 0.1: the page's own successful player response comes FIRST. If it contains
        // direct URLs, they already carry the page's session/visitor/PoToken context.
        let page = pageFormats(from: context)
        if page.found {
            log("page response video=\(page.videoId) source=\(page.source) serverAbr=\(page.serverAbr ? 1 : 0) " +
                "abrHost=\(page.serverAbrHost) adaptive=\(page.adaptiveCount) progressive=\(page.progressiveCount) " +
                "audioMp4=\(page.audio.count)(direct \(page.audio.filter(\.hasDirectURL).count)) " +
                "videoAvc=\(page.video.count)(direct \(page.video.filter(\.hasDirectURL).count)) " +
                "muxed=\(page.muxed.count)(direct \(page.muxed.filter(\.hasDirectURL).count)) " +
                "videoOther=\(page.videoOther) " +
                "directAudioSum=[\(formatSummary(page.audio))] " +
                "directVideoSum=[\(formatSummary(page.video))] " +
                "directMuxedSum=[\(formatSummary(page.muxed))]")
            let directPageMuxed = page.muxed.filter(\.hasDirectURL)
            let directPageVideo = page.video.filter(\.hasDirectURL)
            let directPageAudio = page.audio.filter(\.hasDirectURL)
            for format in (directPageMuxed + directPageVideo + directPageAudio).prefix(8) {
                let host = URL(string: format.url)?.host ?? "-"
                log("page direct url client=PAGE itag=\(format.itag) kind=\(format.kind) " +
                    "host=\(host) len=\(format.url.count) keys=[\(urlKeys(format.url))]")
            }
            if let first = directPageMuxed.first {
                triggerPageFetchProbe(first)
            }
            if let first = directPageVideo.first {
                triggerPageFetchProbe(first)
            }
            if let first = directPageAudio.first {
                triggerPageFetchProbe(first)
            }
            muxed.append(contentsOf: page.muxed)
            video.append(contentsOf: page.video)
            audio.append(contentsOf: page.audio)
        } else if context.pageFormats != nil {
            log("page response present but no usable formats summary", level: "warn")
        } else {
            log("page response not captured yet (native-audio hooks may still be loading the watch page)", level: "warn")
        }

        for client in altClients {
            if Task.isCancelled { break }
            var keys: [String] = []
            if !client.apiKey.isEmpty { keys.append(client.apiKey) }
            if let keysFromPage, !keys.contains(keysFromPage) { keys.append(keysFromPage) }

            var payload: Data?
            var httpStatus = 0
            for key in keys {
                do {
                    let result = try await postAltPlayer(client: client, key: key, videoId: videoId, context: context, cookieHeader: cookieHeader)
                    httpStatus = result.0
                    payload = result.1
                    if httpStatus == 200 { break }
                    log("alt client=\(client.name) http=\(httpStatus) (key\(key == client.apiKey ? "=client" : "=page"), trying next)", level: "warn")
                } catch {
                    log("alt client=\(client.name) error=\(error.localizedDescription)", level: "warn")
                    payload = nil
                    break
                }
            }
            guard let payload, httpStatus == 200 else { continue }
            guard let json = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any] else {
                log("alt client=\(client.name) http=200 but JSON parse failed", level: "warn")
                continue
            }
            let playability = json["playabilityStatus"] as? [String: Any]
            let status = String(playability?["status"] as? String ?? "?")
            let reason = String((playability?["reason"] as? String ?? "")).prefix(120)
            let streaming = json["streamingData"] as? [String: Any]
            let hasServerAbr = streaming?["serverAbrStreamingUrl"] != nil
            if hasServerAbr { serverAbrClients += 1 }
            let extracted = extractFormats(streaming, client: client)
            log("alt client=\(client.name) status=\(status) serverAbr=\(hasServerAbr ? 1 : 0) " +
                "audio=\(extracted.audio.count) videoAvc=\(extracted.video.count) muxed=\(extracted.muxed.count) " +
                "videoOther=\(extracted.videoOther) " +
                "audioSum=[\(formatSummary(extracted.audio))] " +
                "videoSum=[\(formatSummary(extracted.video))] " +
                "muxedSum=[\(formatSummary(extracted.muxed))]" +
                (status == "OK" ? "" : " reason=\(reason)"),
                level: status == "OK" ? "info" : "warn")
            guard status == "OK" else { continue }
            okClients += 1
            muxed.append(contentsOf: extracted.muxed)
            video.append(contentsOf: extracted.video)
            audio.append(contentsOf: extracted.audio)
        }
        return Resolved(muxed: muxed, video: video, audio: audio, okClients: okClients,
                        serverAbrClients: serverAbrClients, cookieHeader: cookieHeader)
    }

    private func extractFormats(_ streaming: [String: Any]?, client: AltClient) -> (audio: [Format], video: [Format], muxed: [Format], videoOther: Int) {
        let adaptive = streaming?["adaptiveFormats"] as? [[String: Any]] ?? []
        let progressive = streaming?["formats"] as? [[String: Any]] ?? []
        var audio: [Format] = []
        var video: [Format] = []
        var muxed: [Format] = []
        var videoOther = 0

        for raw in adaptive + progressive {
            let mime = String(raw["mimeType"] as? String ?? "")
            let lower = mime.lowercased()
            let codecs = Self.codecs(from: mime)
            let url = String(raw["url"] as? String ?? "")
            let cipher = String((raw["signatureCipher"] as? String) ?? (raw["cipher"] as? String) ?? "")
            let hasN = url.contains("?n=") || url.contains("&n=") || cipher.contains("n=")
            let itag = (raw["itag"] as? NSNumber)?.intValue ?? 0
            let bitrate = (raw["bitrate"] as? NSNumber)?.intValue ?? 0
            let width = (raw["width"] as? NSNumber)?.intValue ?? 0
            let height = (raw["height"] as? NSNumber)?.intValue ?? 0
            let fps = (raw["fps"] as? NSNumber)?.intValue ?? 0
            let qualityLabel = String(raw["qualityLabel"] as? String ?? "")
            let hasAudioCodec = lower.contains("mp4a") || lower.contains("opus") || lower.contains("vorbis")
            let kind: String
            if lower.hasPrefix("audio/") {
                kind = lower.hasPrefix("audio/mp4") ? "audio-mp4" : "audio-other"
            } else if lower.hasPrefix("video/") {
                let isH264 = lower.hasPrefix("video/mp4") && codecs.lowercased().contains("avc1")
                if hasAudioCodec {
                    kind = "muxed"
                } else if isH264 {
                    kind = "video-avc1"
                } else {
                    kind = "video-other"
                }
            } else {
                continue
            }
            // Adaptive audio/video-only entries only; progressive muxed live in formats[] but
            // some clients also return adaptive entries with audio codecs, so classify by kind.
            let parsed = Format(
                client: client.name,
                userAgent: client.userAgent,
                itag: itag,
                mimeType: mime,
                codecs: codecs,
                bitrate: bitrate,
                width: width,
                height: height,
                fps: fps,
                qualityLabel: qualityLabel,
                url: url,
                signatureCipher: cipher,
                hasN: hasN,
                kind: kind
            )
            switch kind {
            case "audio-mp4": audio.append(parsed)
            case "video-avc1": video.append(parsed)
            case "muxed": muxed.append(parsed)
            case "video-other": videoOther += 1
            default: break
            }
        }
        return (audio, video, muxed, videoOther)
    }

    private func formatSummary(_ formats: [Format]) -> String {
        formats.prefix(10).map(\.summary).joined(separator: ", ")
    }

    private func selectStreams(
        _ resolved: Resolved,
        needMuxed: Bool = true,
        needAdaptive: Bool = true
    ) async -> Selection {
        var selectedMuxed: Stream?
        var selectedVideo: Stream?
        var selectedAudio: Stream?
        let cookieHeader = resolved.cookieHeader

        if needMuxed {
            let direct = resolved.muxed.filter(\.hasDirectURL)
                .filter { $0.shortMime.lowercased() == "video/mp4" && $0.codecs.lowercased().contains("avc1") }
                .sorted {
                    if $0.height != $1.height { return $0.height > $1.height }
                    return $0.bitrate > $1.bitrate
                }
            log("muxed candidates=\(direct.count) [\(formatSummary(direct))]")
            for format in dedup(direct) {
                if Task.isCancelled { break }
                if let stream = await probeStream(format, headers: mediaHeaders(for: format, cookieHeader: cookieHeader)) {
                    selectedMuxed = stream
                    break
                }
            }
        }

        if needAdaptive {
            let directVideo = resolved.video.filter(\.hasDirectURL)
                .sorted {
                    let aCap = $0.height > 0 && $0.height <= 1080
                    let bCap = $1.height > 0 && $1.height <= 1080
                    if aCap != bCap { return aCap }
                    if $0.height != $1.height { return $0.height > $1.height }
                    return $0.bitrate > $1.bitrate
                }
            log("video-avc candidates=\(directVideo.count) [\(formatSummary(directVideo))]")
            for format in dedup(directVideo) {
                if Task.isCancelled { break }
                if let stream = await probeStream(format, headers: mediaHeaders(for: format, cookieHeader: cookieHeader)) {
                    selectedVideo = stream
                    break
                }
            }

            let directAudio = resolved.audio.filter(\.hasDirectURL)
            let efficient = directAudio.filter { $0.bitrate > 0 && $0.bitrate <= 160000 }
                .sorted { $0.bitrate > $1.bitrate }
            let rest = directAudio.filter { !($0.bitrate > 0 && $0.bitrate <= 160000) }
                .sorted { ($0.bitrate == 0 ? Int.max : $0.bitrate) > ($1.bitrate == 0 ? Int.max : $1.bitrate) }
            let orderedAudio = dedup(efficient + rest)
            log("audio-mp4 candidates=\(orderedAudio.count) [\(formatSummary(orderedAudio))]")
            for format in orderedAudio {
                if Task.isCancelled { break }
                if let stream = await probeStream(format, headers: mediaHeaders(for: format, cookieHeader: cookieHeader)) {
                    selectedAudio = stream
                    break
                }
            }
        }
        return Selection(muxed: selectedMuxed, video: selectedVideo, audio: selectedAudio)
    }

    /// Collapse identical (client, itag) pairs while keeping entries from other clients as
    /// fallbacks (a URL from one client can fail while another client's same itag works).
    private func dedup(_ formats: [Format]) -> [Format] {
        var seen: Set<String> = []
        return formats.filter { seen.insert("\($0.client)|\($0.itag)").inserted }
    }

    private func mediaHeaders(for format: Format, cookieHeader: String?) -> [String: String] {
        var headers: [String: String] = [
            "User-Agent": format.userAgent,
            "Referer": "https://www.youtube.com/",
            "Origin": "https://www.youtube.com",
            "Accept": "*/*",
            "Accept-Language": "en-US,en;q=0.9"
        ]
        if let cookieHeader, !cookieHeader.isEmpty {
            headers["Cookie"] = cookieHeader
        }
        return headers
    }

    /// Query parameter NAMES only (never values) for diagnostics.
    private func urlKeys(_ urlString: String) -> String {
        guard let url = URL(string: urlString),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems, !items.isEmpty else { return "-" }
        return items.map(\.name).sorted().joined(separator: ",")
    }

    private func jsStringLiteral(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let array = String(data: data, encoding: .utf8) else { return "\"\"" }
        return String(array.dropFirst().dropLast())
    }

    /// Ask the page's own JS context to fetch a media URL with page cookies/headers and
    /// report the result asynchronously over the bridge (`nativeVideo`/`urlProbe`).
    private func triggerPageFetchProbe(_ format: Format) {
        guard let wv = webViewProvider(), let url = URL(string: format.url) else { return }
        let script = "(function(){try{var n=window.__onlyuNativeVideo;" +
            "if(n&&n.probeMediaURL)return n.probeMediaURL(\(jsStringLiteral(format.url)));" +
            "return 'missing';}catch(e){return 'error';}})()"
        log("page fetch probe trigger itag=\(format.itag) kind=\(format.kind) host=\(url.host ?? "-") " +
            "len=\(format.url.count) keys=[\(urlKeys(format.url))]")
        wv.evaluateJavaScript(script) { [weak self] result, error in
            Task { @MainActor [weak self] in
                if let error {
                    self?.log("page fetch probe trigger failed: \(error.localizedDescription)", level: "warn")
                } else {
                    self?.log("page fetch probe started id=\(String(describing: result ?? "-")) itag=\(format.itag)")
                }
            }
        }
    }

    private func probeStream(_ format: Format, headers: [String: String]) async -> Stream? {
        guard let url = URL(string: format.url) else { return nil }
        let headerOK = await probeMedia(url: url, headers: headers, client: format.client, format: format, mode: "headers")
        if headerOK {
            log("WIN client=\(format.client) itag=\(format.itag) kind=\(format.kind) " +
                "dims=\(format.width)x\(format.height) bitrate=\(format.bitrate) n=\(format.hasN ? 1 : 0) " +
                "mode=headers keys=[\(urlKeys(format.url))]")
            return Stream(format: format, url: url, headers: headers, label: "\(format.client):\(format.itag):headers")
        }
        let plainOK = await probeMedia(url: url, headers: nil, client: format.client, format: format, mode: "plain")
        if plainOK {
            log("WIN client=\(format.client) itag=\(format.itag) kind=\(format.kind) " +
                "dims=\(format.width)x\(format.height) bitrate=\(format.bitrate) n=\(format.hasN ? 1 : 0) " +
                "mode=plain keys=[\(urlKeys(format.url))]")
            return Stream(format: format, url: url, headers: nil, label: "\(format.client):\(format.itag):plain")
        }
        return nil
    }

    private func probeMedia(
        url: URL,
        headers: [String: String]?,
        client: String,
        format: Format,
        mode: String
    ) async -> Bool {
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 12
        request.setValue("bytes=0-1023", forHTTPHeaderField: "Range")
        if let headers {
            for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
        }
        do {
            let (data, response) = try await altSession.data(for: request)
            let http = response as? HTTPURLResponse
            let status = http?.statusCode ?? 0
            let contentType = http?.value(forHTTPHeaderField: "Content-Type") ?? "-"
            let contentRange = http?.value(forHTTPHeaderField: "Content-Range") ?? "-"
            let ok = status == 200 || status == 206
            var detail = ""
            if !ok {
                let body = String(data: data.prefix(120), encoding: .utf8)?
                    .replacingOccurrences(of: "\n", with: " ") ?? ""
                detail = " body=\"\(body)\""
            }
            let cookieSent = (headers?["Cookie"]?.isEmpty == false) ? 1 : 0
            log("probe client=\(client) itag=\(format.itag) kind=\(format.kind) mode=\(mode) http=\(status) " +
                "cookie=\(cookieSent) keys=[\(urlKeys(format.url))] " +
                "contentType=\(String(contentType.prefix(36))) contentRange=\(String(contentRange.prefix(36))) " +
                "bytes=\(data.count)\(detail)", level: ok ? "info" : "warn")
            return ok
        } catch {
            log("probe client=\(client) itag=\(format.itag) kind=\(format.kind) mode=\(mode) error=\(error.localizedDescription)", level: "warn")
            return false
        }
    }

    private func postAltPlayer(
        client: AltClient,
        key: String,
        videoId: String,
        context: Context,
        cookieHeader: String?
    ) async throws -> (Int, Data) {
        guard let url = URL(string: "https://www.youtube.com/youtubei/v1/player?key=\(key)&prettyPrint=false") else {
            throw URLError(.badURL)
        }
        let version = (client.name == "WEB" && !context.clientVersion.isEmpty) ? context.clientVersion : client.version
        let userAgent = (client.name == "WEB" && !context.userAgent.isEmpty) ? context.userAgent : client.userAgent
        let contextBody: [String: Any]
        if client.name == "WEB", let pageContext = context.pageContext {
            // Reuse the page's own INNERTUBE_CONTEXT (client/visitor/screen/user fields) so the
            // request looks as close as possible to the one the watch page just made.
            var merged = pageContext
            var clientDict = merged["client"] as? [String: Any] ?? [:]
            clientDict["clientName"] = "WEB"
            clientDict["clientVersion"] = version
            clientDict["userAgent"] = userAgent
            if !context.visitorData.isEmpty { clientDict["visitorData"] = context.visitorData }
            if !context.hl.isEmpty { clientDict["hl"] = context.hl }
            if !context.gl.isEmpty { clientDict["gl"] = context.gl }
            merged["client"] = clientDict
            contextBody = merged
        } else {
            contextBody = ["client": client.context(hl: context.hl, gl: context.gl, visitorData: context.visitorData)]
        }
        let body: [String: Any] = [
            "context": contextBody,
            "videoId": videoId,
            "contentCheckOk": true,
            "racyCheckOk": true
        ]
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.timeoutInterval = 12
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue(client.clientId, forHTTPHeaderField: "X-YouTube-Client-Name")
        request.setValue(version, forHTTPHeaderField: "X-YouTube-Client-Version")
        request.setValue("https://www.youtube.com", forHTTPHeaderField: "Origin")
        request.setValue("https://www.youtube.com/", forHTTPHeaderField: "Referer")
        request.setValue("1", forHTTPHeaderField: "X-Goog-Api-Format-Version")
        if !context.visitorData.isEmpty {
            request.setValue(context.visitorData, forHTTPHeaderField: "X-Goog-Visitor-Id")
        }
        if let cookieHeader, !cookieHeader.isEmpty {
            request.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }
        let (data, response) = try await altSession.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        return (status, data)
    }

    private struct CookieDebug {
        let header: String?
        let total: Int
        let relevant: Int
        let domains: [String]
    }

    private func youtubeCookieHeader() async -> CookieDebug {
        let cookies: [HTTPCookie] = await withCheckedContinuation { continuation in
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { all in
                continuation.resume(returning: all)
            }
        }
        let relevant = cookies.filter { $0.domain.contains("youtube.com") || $0.domain.contains("google.com") }
        let domains = Array(Set(relevant.map { $0.domain })).sorted()
        return CookieDebug(
            header: HTTPCookie.requestHeaderFields(with: relevant)["Cookie"],
            total: cookies.count,
            relevant: relevant.count,
            domains: domains
        )
    }

    private struct PageFormats {
        let found: Bool
        let videoId: String
        let source: String
        let serverAbr: Bool
        let serverAbrHost: String
        let adaptiveCount: Int
        let progressiveCount: Int
        let audio: [Format]
        let video: [Format]
        let muxed: [Format]
        let videoOther: Int
    }

    /// Parse the page-captured player response summary (set by `native-audio.js` via
    /// `window.__onlyuPageFormats`) into spike formats with client "PAGE".
    private func pageFormats(from context: Context) -> PageFormats {
        guard let raw = context.pageFormats, (raw["found"] as? Bool) == true else {
            return PageFormats(found: false, videoId: "-", source: "-", serverAbr: false, serverAbrHost: "-",
                               adaptiveCount: 0, progressiveCount: 0, audio: [], video: [], muxed: [], videoOther: 0)
        }
        let source = raw["source"] as? String ?? "?"
        let videoId = raw["videoId"] as? String ?? "-"
        let serverAbr = (raw["serverAbr"] as? Bool) ?? ((raw["serverAbr"] as? NSNumber)?.boolValue ?? false)
        let abrHost = raw["serverAbrHost"] as? String ?? "-"
        let adaptive = (raw["adaptiveCount"] as? NSNumber)?.intValue ?? 0
        let progressive = (raw["progressiveCount"] as? NSNumber)?.intValue ?? 0
        let videoOther = (raw["videoOtherCount"] as? NSNumber)?.intValue ?? 0
        func convert(_ key: String, kind: String) -> [Format] {
            let list = raw[key] as? [[String: Any]] ?? []
            return list.map { dict in
                let mime = dict["mimeType"] as? String ?? ""
                let codecs = dict["codecs"] as? String ?? ""
                let url = dict["url"] as? String ?? ""
                let cipher = dict["signatureCipher"] as? String ?? ""
                let hasN = (dict["hasN"] as? Bool) ?? ((dict["hasN"] as? NSNumber)?.boolValue ?? false)
                return Format(
                    client: "PAGE",
                    userAgent: context.userAgent.isEmpty ? "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" : context.userAgent,
                    itag: (dict["itag"] as? NSNumber)?.intValue ?? 0,
                    mimeType: mime,
                    codecs: codecs,
                    bitrate: (dict["bitrate"] as? NSNumber)?.intValue ?? 0,
                    width: (dict["width"] as? NSNumber)?.intValue ?? 0,
                    height: (dict["height"] as? NSNumber)?.intValue ?? 0,
                    fps: (dict["fps"] as? NSNumber)?.intValue ?? 0,
                    qualityLabel: dict["qualityLabel"] as? String ?? "",
                    url: url,
                    signatureCipher: cipher,
                    hasN: hasN,
                    kind: kind
                )
            }
        }
        return PageFormats(
            found: true,
            videoId: videoId,
            source: source,
            serverAbr: serverAbr,
            serverAbrHost: abrHost,
            adaptiveCount: adaptive,
            progressiveCount: progressive,
            audio: convert("audio", kind: "audio-mp4"),
            video: convert("videoAvc", kind: "video-avc1"),
            muxed: convert("muxed", kind: "muxed"),
            videoOther: videoOther
        )
    }

    // MARK: Player

    /// Resolve one stream into an AVPlayerItem (direct muxed or composition of video + audio).
    private func makeItem(muxed: Stream) async throws -> AVPlayerItem {
        let asset = makeAsset(url: muxed.url, headers: muxed.headers)
        log("build muxed item itag=\(muxed.format.itag) host=\(muxed.url.host ?? "-") headers=\(muxed.headers == nil ? 0 : 1)")
        return AVPlayerItem(asset: asset)
    }

    private func makeItem(video: Stream, audio: Stream) async throws -> AVPlayerItem {
        let videoAsset = makeAsset(url: video.url, headers: video.headers)
        let audioAsset = makeAsset(url: audio.url, headers: audio.headers)
        log("build adaptive composition videoItag=\(video.format.itag) audioItag=\(audio.format.itag) " +
            "headers=\(video.headers == nil ? 0 : 1)/\(audio.headers == nil ? 0 : 1) " +
            "hosts=\(video.url.host ?? "-")/\(audio.url.host ?? "-")")
        return try await makeCompositionItem(
            videoAsset: videoAsset,
            audioAsset: audioAsset,
            label: "videoItag=\(video.format.itag) audioItag=\(audio.format.itag)"
        )
    }

    /// Combine a video-only and audio-only asset into an AVMutableComposition AVPlayerItem.
    private func makeCompositionItem(videoAsset: AVURLAsset, audioAsset: AVURLAsset, label: String) async throws -> AVPlayerItem {
        let videoTracks = try await videoAsset.loadTracks(withMediaType: .video)
        let audioTracks = try await audioAsset.loadTracks(withMediaType: .audio)
        guard let sourceVideo = videoTracks.first else {
            throw NSError(domain: "onlyu.nativevideo", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "video asset has no video track (\(label))"])
        }
        guard let sourceAudio = audioTracks.first else {
            throw NSError(domain: "onlyu.nativevideo", code: 2,
                          userInfo: [NSLocalizedDescriptionKey: "audio asset has no audio track (\(label))"])
        }
        let videoDuration = try await videoAsset.load(.duration)
        let audioDuration = try await audioAsset.load(.duration)
        let duration = CMTimeMinimum(videoDuration, audioDuration)
        guard duration.isValid, duration.seconds > 0, duration.seconds.isFinite else {
            throw NSError(domain: "onlyu.nativevideo", code: 3,
                          userInfo: [NSLocalizedDescriptionKey: "invalid composition duration v=\(videoDuration.seconds) a=\(audioDuration.seconds)"])
        }
        let composition = AVMutableComposition()
        let compVideo = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid)
        let compAudio = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)
        guard let compVideo, let compAudio else {
            throw NSError(domain: "onlyu.nativevideo", code: 4,
                          userInfo: [NSLocalizedDescriptionKey: "could not add composition tracks"])
        }
        let range = CMTimeRange(start: .zero, duration: duration)
        try compVideo.insertTimeRange(range, of: sourceVideo, at: .zero)
        try compAudio.insertTimeRange(range, of: sourceAudio, at: .zero)
        if let transform = try? await sourceVideo.load(.preferredTransform) {
            compVideo.preferredTransform = transform
        }
        let videoSize = try? await sourceVideo.load(.naturalSize)
        log("composition built \(label) dur=\(String(format: "%.1f", duration.seconds)) " +
            "vSize=\(videoSize.map { "\(Int($0.width))x\(Int($0.height))" } ?? "-")")
        return AVPlayerItem(asset: composition)
    }

    private func makeAsset(url: URL, headers: [String: String]?) -> AVURLAsset {
        if let headers {
            // Private AVFoundation key, guarded as a dictionary option (personal-use app),
            // same as NativeAudioHandoff.
            return AVURLAsset(url: url, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
        }
        return AVURLAsset(url: url)
    }

    private func installPlayer(item: AVPlayerItem, label: String) {
        removePlayerOnly()
        let p = AVPlayer(playerItem: item)
        p.isMuted = false
        p.automaticallyWaitsToMinimizeStalling = true
        p.allowsExternalPlayback = true
        p.actionAtItemEnd = .pause
        let layer = AVPlayerLayer(player: p)
        layer.videoGravity = .resizeAspect
        layer.frame = surface.bounds
        surface.layer.addSublayer(layer)
        self.player = p
        self.item = item
        self.playerLayer = layer
        self.tickTask?.cancel()

        statusObservation = item.observe(\.status, options: [.initial, .new]) { [weak self] observed, _ in
            let raw = observed.status.rawValue
            let errorText = observed.error.map { Self.describeError($0) }
            Task { @MainActor [weak self] in
                guard let self else { return }
                let name: String
                switch AVPlayerItem.Status(rawValue: raw) {
                case .readyToPlay: name = "ready"
                case .failed: name = "failed"
                case .unknown: name = "unknown"
                default: name = "?"
                }
                self.log("\(label) item status=\(name)" + (errorText.map { " error=\($0)" } ?? ""))
                if name == "failed" { self.setStatus("\(label) failed") }
            }
        }
        tcsObservation = p.observe(\.timeControlStatus, options: [.new]) { [weak self] observed, _ in
            let raw = observed.timeControlStatus.rawValue
            Task { @MainActor [weak self] in
                guard let self else { return }
                let name: String
                switch AVPlayer.TimeControlStatus(rawValue: raw) {
                case .playing: name = "playing"
                case .waitingToPlayAtSpecifiedRate: name = "waiting"
                case .paused: name = "paused"
                default: name = "?"
                }
                self.log("\(label) tcs=\(name) reason=\(p.reasonForWaitingToPlay?.rawValue ?? "-")")
            }
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in self?.log("\(label) ended") }
        }
        failObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] note in
            let text = (note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error)
                .map { Self.describeError($0) } ?? "unknown"
            Task { @MainActor [weak self] in self?.log("\(label) FAILED play-to-end: \(text)", level: "error") }
        }
        stallObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemPlaybackStalled,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in self?.log("\(label) STALLED", level: "warn") }
        }
        errorLogObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemNewErrorLogEntry,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, let item = self.item else { return }
                for event in item.errorLog()?.events ?? [] {
                    self.log("\(label) errorLog status=\(event.errorStatusCode) domain=\(event.errorDomain) " +
                        "comment=\(Self.redactURLs(event.errorComment ?? "-")) host=\(URL(string: event.uri ?? "")?.host ?? "-")",
                        level: "warn")
                }
            }
        }
    }

    private func logSnapshot(label: String) {
        guard let item, let player else { return }
        let t = player.currentTime().seconds
        let duration = item.duration.seconds
        let tcs: String
        switch player.timeControlStatus {
        case .playing: tcs = "playing"
        case .waitingToPlayAtSpecifiedRate: tcs = "waiting"
        case .paused: tcs = "paused"
        @unknown default: tcs = "?"
        }
        let loaded = item.loadedTimeRanges.map { v -> String in
            let r = v.timeRangeValue
            return "\(String(format: "%.1f", r.start.seconds))+\(String(format: "%.1f", r.duration.seconds))"
        }.joined(separator: ",")
        let access = item.accessLog()?.events.last
        let observed = access?.observedBitrate ?? 0
        let indicated = access?.indicatedBitrate ?? 0
        let dropped = access?.numberOfDroppedVideoFrames ?? 0
        let stalls = access?.numberOfStalls ?? 0
        log("\(label) tick t=\(String(format: "%.2f", t)) dur=\(String(format: "%.1f", duration)) " +
            "tcs=\(tcs) rate=\(String(format: "%.2f", player.rate)) keepUp=\(item.isPlaybackLikelyToKeepUp ? 1 : 0) " +
            "size=\(Self.sizeText(item.presentationSize)) loaded=[\(loaded)] observed=\(Int(observed)) indicated=\(Int(indicated)) dropped=\(dropped) stalls=\(stalls)")
        setStatus("\(label) t=\(String(format: "%.1f", t))/\(String(format: "%.0f", duration)) \(tcs)")
    }

    private func waitReady(label: String, timeout: Double) async -> Bool {
        guard let item, let player else { return false }
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if Task.isCancelled { return false }
            if item.status == .readyToPlay { return true }
            if item.status == .failed {
                log("\(label) item failed before ready: \(item.error.map { Self.describeError($0) } ?? "unknown")", level: "error")
                return false
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        log("\(label) ready timeout after \(Int(timeout))s status=\(item.status.rawValue) loaded=[\(item.loadedTimeRanges.count)]", level: "warn")
        _ = player
        return false
    }

    private func beginPlayback(label: String) {
        guard let player, let item else { return }
        let sessionOK = PlaybackAudioSession.activateExclusive()
        log("\(label) session exclusiveOK=\(sessionOK ? 1 : 0) [\(PlaybackAudioSession.statusText())]")
        player.play()
        log("\(label) play called t=\(String(format: "%.2f", player.currentTime().seconds)) " +
            "tcs=\(String(format: "%d", player.timeControlStatus.rawValue))")
    }

    /// Single-test mode: play until stopped/cancelled or ended/failed.
    private func playUntilStopped(stream: Stream, label: String, videoId: String) async -> Bool {
        let item: AVPlayerItem
        do {
            item = try await makeItem(muxed: stream)
        } catch {
            log("\(label) build failed: \(Self.describeError(error))", level: "error")
            return false
        }
        if Task.isCancelled { return false }
        installPlayer(item: item, label: label)
        guard await waitReady(label: label, timeout: 14) else { return false }
        if Task.isCancelled { return false }
        beginPlayback(label: label)
        return await monitorUntilEndedOrCancelled(label: label, videoId: videoId)
    }

    private func playUntilStopped(videoStream: Stream, audioStream: Stream, label: String, videoId: String) async -> Bool {
        let item: AVPlayerItem
        do {
            item = try await makeItem(video: videoStream, audio: audioStream)
        } catch {
            log("\(label) build failed: \(Self.describeError(error))", level: "error")
            return false
        }
        if Task.isCancelled { return false }
        installPlayer(item: item, label: label)
        guard await waitReady(label: label, timeout: 14) else { return false }
        if Task.isCancelled { return false }
        beginPlayback(label: label)
        return await monitorUntilEndedOrCancelled(label: label, videoId: videoId)
    }

    private func monitorUntilEndedOrCancelled(label: String, videoId: String, window: TimeInterval = 180) async -> Bool {
        let startedAt = Date()
        var progressedFrom: Double?
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(1))
            if Task.isCancelled { return false }
            guard let item, let player else { return false }
            if item.status == .failed {
                let text = item.error.map { Self.describeError($0) } ?? "unknown"
                log("\(label) FAILED item status=failed error=\(text)", level: "error")
                return false
            }
            let t = player.currentTime().seconds
            if t.isFinite, t > 0.25, progressedFrom == nil { progressedFrom = t }
            logSnapshot(label: label)
            let duration = item.duration.seconds
            if duration.isFinite, duration > 0, t >= duration - 0.2 {
                log("\(label) reached end t=\(String(format: "%.1f", t)) dur=\(String(format: "%.1f", duration))")
                return true
            }
            if Date().timeIntervalSince(startedAt) > window {
                log("\(label) single-test \(Int(window))s window reached", level: "warn")
                return progressedFrom != nil
            }
        }
        return false
    }

    // MARK: Local synthetic clip (decoupled from YouTube extraction)

    /// Test L: validate the native layer/audio/overlay with a bundled 15 s H.264+AAC clip.
    /// `local-muxed` plays the muxed MP4 directly; `local-composition` combines the bundled
    /// video-only MP4 with the audio-only M4A via AVMutableComposition.
    private func runLocal(mode: TestMode, videoId: String) async {
        let isComposition = (mode == .localComposition)
        let label = isComposition ? "local-composition" : "local-muxed"
        let bundle = Bundle.main
        let muxURL = bundle.url(forResource: "native-video-test", withExtension: "mp4")
        let videoURL = bundle.url(forResource: "native-video-test-video", withExtension: "mp4")
        let audioURL = bundle.url(forResource: "native-video-test-audio", withExtension: "m4a")
        log("local test start mode=\(mode.rawValue) video=\(videoId) mux=\(muxURL != nil ? 1 : 0) " +
            "videoOnly=\(videoURL != nil ? 1 : 0) audioOnly=\(audioURL != nil ? 1 : 0) " +
            "bundle=\(bundle.bundlePath)")
        guard let muxURL, let videoURL, let audioURL else {
            log("local test missing bundled clip resources (native-video-test.mp4 / -video.mp4 / -audio.m4a)", level: "error")
            stop(restoreWeb: true, log: "local-missing")
            return
        }
        if !(await enterOverlayIfNeeded()) {
            stop(restoreWeb: true, log: "no-overlay")
            return
        }
        if Task.isCancelled { return }
        let item: AVPlayerItem
        do {
            if isComposition {
                item = try await makeCompositionItem(
                    videoAsset: AVURLAsset(url: videoURL),
                    audioAsset: AVURLAsset(url: audioURL),
                    label: "local bundled video+audio"
                )
            } else {
                item = AVPlayerItem(asset: AVURLAsset(url: muxURL))
                log("local muxed item built url=\(muxURL.lastPathComponent)")
            }
        } catch {
            log("\(label) build failed: \(Self.describeError(error))", level: "error")
            stop(restoreWeb: true, log: "local-build-failed")
            return
        }
        setStatus("\(label) starting")
        let ok = await playItemFor(seconds: 15, item: item, label: label)
        if Task.isCancelled { return }
        stop(restoreWeb: true, log: ok ? "local-done" : "local-failed")
    }

    private func playItemFor(seconds: Double, item: AVPlayerItem, label: String) async -> Bool {
        if Task.isCancelled { return false }
        installPlayer(item: item, label: label)
        guard await waitReady(label: label, timeout: 12) else {
            log("\(label) result ready=false", level: "warn")
            removePlayerOnly()
            return false
        }
        if Task.isCancelled { removePlayerOnly(); return false }
        beginPlayback(label: label)
        var advanced = false
        let ticks = Int(seconds)
        for _ in 0..<ticks {
            if Task.isCancelled { break }
            try? await Task.sleep(for: .seconds(1))
            if let player { if player.currentTime().seconds > 0.25 { advanced = true } }
            logSnapshot(label: label)
        }
        let t = player?.currentTime().seconds ?? 0
        log("\(label) result advanced=\(advanced ? 1 : 0) t=\(String(format: "%.2f", t))")
        removePlayerOnly()
        return advanced
    }

    /// Timed phase for the `both` mode: returns true when playback actually advanced.
    private func playFor(seconds: Double, stream: Stream, label: String, videoId: String) async -> Bool {
        let item: AVPlayerItem
        do {
            item = try await makeItem(muxed: stream)
        } catch {
            log("\(label) build failed: \(Self.describeError(error))", level: "error")
            return false
        }
        if Task.isCancelled { return false }
        installPlayer(item: item, label: label)
        guard await waitReady(label: label, timeout: 12) else {
            log("\(label) result ready=false", level: "warn")
            removePlayerOnly()
            return false
        }
        if Task.isCancelled { removePlayerOnly(); return false }
        beginPlayback(label: label)
        var advanced = false
        let ticks = Int(seconds)
        for _ in 0..<ticks {
            if Task.isCancelled { break }
            try? await Task.sleep(for: .seconds(1))
            if let player { if player.currentTime().seconds > 0.25 { advanced = true } }
            logSnapshot(label: label)
        }
        let t = player?.currentTime().seconds ?? 0
        log("\(label) result advanced=\(advanced ? 1 : 0) t=\(String(format: "%.2f", t))")
        removePlayerOnly()
        return advanced
    }

    private func playFor(seconds: Double, videoStream: Stream, audioStream: Stream, label: String, videoId: String) async -> Bool {
        let item: AVPlayerItem
        do {
            item = try await makeItem(video: videoStream, audio: audioStream)
        } catch {
            log("\(label) build failed: \(Self.describeError(error))", level: "error")
            return false
        }
        if Task.isCancelled { return false }
        installPlayer(item: item, label: label)
        guard await waitReady(label: label, timeout: 12) else {
            log("\(label) result ready=false", level: "warn")
            removePlayerOnly()
            return false
        }
        if Task.isCancelled { removePlayerOnly(); return false }
        beginPlayback(label: label)
        var advanced = false
        let ticks = Int(seconds)
        for _ in 0..<ticks {
            if Task.isCancelled { break }
            try? await Task.sleep(for: .seconds(1))
            if let player { if player.currentTime().seconds > 0.25 { advanced = true } }
            logSnapshot(label: label)
        }
        let t = player?.currentTime().seconds ?? 0
        log("\(label) result advanced=\(advanced ? 1 : 0) t=\(String(format: "%.2f", t))")
        removePlayerOnly()
        return advanced
    }

    private func removePlayerOnly() {
        tickTask?.cancel()
        tickTask = nil
        statusObservation?.invalidate()
        statusObservation = nil
        tcsObservation?.invalidate()
        tcsObservation = nil
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        if let failObserver { NotificationCenter.default.removeObserver(failObserver) }
        if let stallObserver { NotificationCenter.default.removeObserver(stallObserver) }
        if let errorLogObserver { NotificationCenter.default.removeObserver(errorLogObserver) }
        endObserver = nil
        failObserver = nil
        stallObserver = nil
        errorLogObserver = nil
        backgroundObservers.forEach { NotificationCenter.default.removeObserver($0) }
        backgroundObservers = []
        NativeVideoSpikeFeature.isHLSPlayerActive = false
        player?.pause()
        playerLayer?.removeFromSuperlayer()
        playerLayer = nil
        player = nil
        item = nil
    }

    private static func codecs(from mime: String) -> String {
        guard let range = mime.range(of: "codecs=") else { return "" }
        return mime[range.upperBound...]
            .trimmingCharacters(in: CharacterSet(charactersIn: "\" "))
    }

    private nonisolated static func redactURLs(_ text: String) -> String {
        text.replacingOccurrences(of: "https?://\\S+", with: "<url>", options: .regularExpression)
    }

    private static func sizeText(_ size: CGSize) -> String {
        "\(Int(size.width))x\(Int(size.height))"
    }

    private nonisolated static func describeError(_ error: Error) -> String {
        let ns = error as NSError
        var parts = ["\(ns.domain)#\(ns.code) \"\(redactURLs(ns.localizedDescription))\""]
        if let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError {
            parts.append("underlying=\(underlying.domain)#\(underlying.code) \"\(redactURLs(underlying.localizedDescription))\"")
        }
        return parts.joined(separator: " ")
    }
}
