#if ONLYU_NATIVE_VIDEO_SPIKE
import AVFoundation
import UIKit
import WebKit

/// Test D: the open video in 1440p or 2160p in the native player (docs/PLAN.md, "Native 4K test").
///
/// The page's paused player is moved along ahead of native. What it loads is copied by media-tap.js,
/// repackaged by `HighResStream` and played by AVPlayer. YouTube gets no request of ours. If the data
/// runs out, native goes back to its normal stream.
@MainActor
final class NativeHighResPlayback {
    private let webViewProvider: () -> WKWebView?
    private let player: NativePlayer
    private let tap: NativeHighResTest
    private let diagnostics: DiagnosticsStore
    private let queue = DispatchQueue(label: "onlyu.highres", qos: .userInitiated)
    private var stream: HighResStream?
    private var task: Task<Void, Never>?

    /// How far ahead of the playhead data is wanted, and how much there has to be to begin.
    private static let ahead = 45_000
    private static let enough = 12_000

    init(webViewProvider: @escaping () -> WKWebView?, player: NativePlayer, tap: NativeHighResTest,
         diagnostics: DiagnosticsStore) {
        self.webViewProvider = webViewProvider
        self.player = player
        self.tap = tap
        self.diagnostics = diagnostics
        player.onHighResEnd = { [weak self] in self?.stop($0) }
    }

    private func log(_ message: String, level: String = "info") {
        diagnostics.appendLog(script: "highres-play", level: level, message: message)
        #if DEBUG && targetEnvironment(simulator)
        print("highres-play \(message)")
        fflush(stdout)
        #endif
    }

    func start() {
        guard task == nil, !tap.isRunning else { return diagnostics.setNativeVideoStatus("a test is already running") }
        guard player.isStreaming, let videoId = player.videoId, videoId.isYouTubeVideoID else {
            return diagnostics.setNativeVideoStatus("Test D: open a 4K video in the native player first")
        }
        guard #available(iOS 26.2, *) else { return diagnostics.setNativeVideoStatus("Test D needs iOS 26.2") }
        do {
            stream = try HighResStream(minimumSide: 1920) { [weak self] text in
                Task { @MainActor [weak self] in self?.log(text) }
            }
        } catch { return log("no room for the stream: \(error.localizedDescription)", level: "error") }
        tap.onPiece = { [weak self] track, mime, starts, text in
            guard let self, let stream = self.stream else { return }
            self.queue.async {
                if let data = Data(base64Encoded: text) { stream.add(track: track, mime: mime, data: data, starts: starts) }
            }
        }
        tap.onIndex = { [weak self] fileSize, times in
            guard let self, let stream = self.stream else { return }
            self.queue.async { stream.addIndex(fileSize: fileSize, times: times) }
        }
        UIApplication.shared.isIdleTimerDisabled = true
        task = Task { [weak self] in await self?.run(videoId) }
    }

    /// Native's own stream has to be back, or gone, by now.
    func stop(_ reason: String) {
        guard task != nil else { return }
        if player.isHighRes { return player.leaveHighRes(reason) }
        task?.cancel()
        task = nil
        tap.onPiece = nil
        tap.onIndex = nil
        stream?.stop()
        stream = nil
        UIApplication.shared.isIdleTimerDisabled = false
        webViewProvider()?.evaluateJavaScript("window.__onlyuMediaTap&&window.__onlyuMediaTap.endFeed()")
        log("RESULT ended (\(reason)) thermal=\(NativeHighResTest.thermal)")
        diagnostics.setNativeVideoStatus("Test D ended: \(reason)")
    }

    private func run(_ videoId: String) async {
        guard let stream else { return }
        let url: URL
        do { url = try await stream.serve() } catch { return stop("server failed: \(error)") }
        guard let asked = await page("load('\(videoId)',\(player.playhead))") as? String else {
            return stop("the page can't load this video for it")
        }
        log("asked the page at \(Int(player.playhead))s for \(asked)")
        guard asked.hasPrefix("hd2160") || asked.hasPrefix("hd1440") else { return stop("nothing above 1080p here") }
        if asked.hasPrefix("hd2160") { stream.expect(over: 2560) }
        let startedAt = Date()
        var lastNews = Date()
        var last = (missing: -1, received: 0)
        var reloads = 0
        var tick = 0
        var lowest = Int.max
        #if DEBUG && targetEnvironment(simulator)
        // No VP9 decoder here: a player on the Mac takes the stream instead. `ONLYU_HIGHRES_SWAP=1` swaps
        // anyway, to see the way back.
        let isDry = ProcessInfo.processInfo.environment["ONLYU_HIGHRES_SWAP"] != "1"
        var announced = false
        #else
        let isDry = false
        #endif
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            tick += 1
            var from: Int? = Int(player.playhead * 1_000)
            #if DEBUG && targetEnvironment(simulator)
            if announced { from = nil }
            #endif
            let state = stream.state(from: from, ahead: Self.ahead)
            if !state.hasHeads {
                if Date().timeIntervalSince(startedAt) > 25 { return stop("the page sent nothing above 1080p") }
                if tick % 3 == 0 { _ = await page("askQuality()") }
            }
            if last != (state.missing ?? -1, state.received) || state.missing == nil { lastNews = Date() }
            last = (state.missing ?? -1, state.received)
            let quiet = Date().timeIntervalSince(lastNews)

            var web = ""
            if state.hasHeads, let missing = state.missing {
                if quiet > 12 {
                    guard reloads < 3 else { return stop("the page stopped sending") }
                    reloads += 1
                    lastNews = Date()
                    log("nothing for \(Int(quiet))s, loading again at \(missing / 1_000)s", level: "warn")
                    _ = await page("load('\(videoId)',\(Double(missing) / 1_000))")
                } else if let text = await page("feed(\(Double(missing) / 1_000),\(quiet > 4))") as? String,
                          let stats = try? JSONDecoder().decode(NativeHighResTest.Stats.self, from: Data(text.utf8)) {
                    web = " page=\(Int(stats.time))s+\(Int(stats.ahead)) \(stats.quality) paused=\(stats.paused ? 1 : 0) " +
                        "lost=\(stats.sent.dropped / 1_048_576)MB queued=\(stats.queued / 1_048_576)MB"
                }
            }
            guard !Task.isCancelled else { return }
            if !player.isHighRes, !isDry, state.hasHeads, state.missing == nil || state.filled >= Self.enough {
                log("ready after \(Int(Date().timeIntervalSince(startedAt)))s: \(state.size), \(state.filled / 1_000)s there")
                player.startHighRes(url)
            }
            #if DEBUG && targetEnvironment(simulator)
            if isDry, !announced, state.hasHeads, state.filled >= Self.enough {
                announced = true
                log("URL \(url.absoluteString)")
            }
            #endif
            if player.isHighRes { lowest = min(lowest, state.missing == nil ? Self.ahead : state.filled) }
            diagnostics.setNativeVideoStatus("Test D: \(state.size) \(state.filled / 1_000)s ahead")
            if tick <= 10 ? tick % 2 == 0 : tick % 10 == 0 {
                log("\(player.isHighRes ? "4K" : "waiting") \(player.playbackText) ahead=\(state.filled / 1_000)s " +
                    "lowest=\(lowest == .max ? "-" : "\(lowest / 1_000)")s waiting=\(state.waiting) disk=\(state.bytes / 1_048_576)MB " +
                    "got=\(state.received / 1_048_576)MB reloads=\(reloads) thermal=\(NativeHighResTest.thermal) " +
                    "mem=\(NativeHighResTest.memory)\(web)")
            }
        }
    }

    private func page(_ call: String) async -> Any? {
        guard let webView = webViewProvider() else { return nil }
        return await withCheckedContinuation { done in
            webView.evaluateJavaScript("(function(){try{return window.__onlyuMediaTap.\(call)}catch(e){return null}})()") { value, _ in
                done.resume(returning: value)
            }
        }
    }
}
#endif
