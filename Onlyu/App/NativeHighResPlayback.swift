import AVFoundation
import UIKit
import VideoToolbox
import WebKit

/// 1440p and 2160p in the native player, whose own stream stops at 1080p (docs/ARCHITECTURE.md).
///
/// The page's paused player is moved along ahead of native. What it loads is copied by media-tap.js,
/// repackaged by `HighResStream` and played by AVPlayer. YouTube gets no request of ours. The page may
/// sleep while the app is off screen, so native then plays what is there and goes back to its normal
/// stream before that runs out.
@MainActor
final class NativeHighResPlayback: NSObject, WKScriptMessageHandler {
    static let tapHandlerName = "onlyuTap"

    /// AVPlayer takes VP9 only from here on.
    nonisolated static var isSupported: Bool {
        if #available(iOS 26.2, *) { return true }
        return false
    }

    /// On iOS a player made before this never takes VP9 (`-11848`), so it runs before there is one.
    static func registerDecoder() {
        guard #available(iOS 26.2, *) else { return }
        VTRegisterSupplementalVideoDecoderIfAvailable(kCMVideoCodecType_VP9)
    }

    private let webViewProvider: () -> WKWebView?
    private let player: NativePlayer
    private let diagnostics: DiagnosticsStore
    private let queue = DispatchQueue(label: "onlyu.highres", qos: .userInitiated)
    private var stream: HighResStream?
    #if ONLYU_NATIVE_VIDEO_SPIKE
    /// Takes the page's data instead while a test runs.
    var testStream: HighResStream?
    private var receiver: HighResStream? { testStream ?? stream }
    #else
    private var receiver: HighResStream? { stream }
    #endif
    private var task: Task<Void, Never>?
    private var height = 0
    /// The page's data plays in place of YouTube's stream, or is about to: from where, in seconds.
    private var standInFrom: Double?
    /// Another start, or an end, since.
    private var standInRun = 0
    /// When to move from it to YouTube's stream.
    private var wayBack = NativeStandIn.Return()
    /// It didn't work for this video, so it isn't tried again until picked or back from the lock screen.
    private var failedVideo: String?
    private var lastNews = Date()
    private var wasAway = false

    /// Whether the page keeps up with this video, and what may still be tried.
    private var feed = HighResFeedPolicy()
    private var feedVideo: String?
    private var retryTask: Task<Void, Never>?
    /// Milliseconds on disk ahead of the playhead, a second ago at most.
    private var filled = 0

    /// Milliseconds. How far ahead of the playhead data is wanted, and what has to be left for the way
    /// back to the normal stream while the app is off screen.
    private var ahead: Int { diagnostics.network.state.isGenerous ? 90_000 : 45_000 }
    private static let reserve = 18_000.0

    init(webViewProvider: @escaping () -> WKWebView?, player: NativePlayer, diagnostics: DiagnosticsStore) {
        self.webViewProvider = webViewProvider
        self.player = player
        self.diagnostics = diagnostics
        super.init()
        player.onHighResEnd = { [weak self] in self?.ended($0, failed: $1) }
        player.onHighResCheck = { [weak self] in self?.consider() }
        player.onHighResPick = { [weak self] in
            self?.failedVideo = nil
            self?.feedVideo = nil
            self?.consider()
        }
        player.highResAhead = { [weak self] in Double(self?.filled ?? 0) / 1_000 }
        player.highResOffers = { [weak self] in await self?.offers($0) ?? [] }
        player.standIn = { [weak self] in await self?.startStandIn($0, at: $1) }
        player.onStandInCancelled = { [weak self] in
            if self?.standInFrom != nil { self?.ended("not needed", failed: false) }
        }
        player.onReturnFailed = { [weak self] in self?.wayBack.failed() }
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(left), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(returned), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    private func log(_ message: String, level: String = "info") {
        diagnostics.appendLog(script: "highres-play", level: level, message: message)
        #if DEBUG && targetEnvironment(simulator)
        print("highres-play \(message)")
        fflush(stdout)
        #endif
    }

    private static var isAway: Bool { UIApplication.shared.applicationState == .background }

    // MARK: When

    private func offers(_ videoId: String) async -> [Int] {
        guard Self.isSupported, videoId.isYouTubeVideoID,
              let text = await page("offers('\(videoId)')") as? String else { return [] }
        return text.split(separator: ",").compactMap { Int($0) }
    }

    /// The picked height, or the next one down that this video has and the page can keep up with.
    private var wanted: Int? {
        guard !feed.isOver else { return nil }
        let picked = UserDefaults.standard.integer(forKey: NativePlayerModel.highQualityKey)
        return player.highQualities.first { $0 <= min(picked, feed.ceiling ?? .max) }
    }

    /// Starts or changes it if all is right. Called whenever something changes that matters.
    private func consider() {
        if feedVideo != player.videoId {
            feedVideo = player.videoId
            feed = HighResFeedPolicy()
            retryTask?.cancel()
        }
        // That ends first.
        guard standInFrom == nil else { return }
        guard Self.isSupported, player.isStreaming, let videoId = player.videoId, videoId.isYouTubeVideoID,
              let wanted, videoId != failedVideo else {
            // Another pick while it was still loading.
            if task != nil, !player.isHighRes, wanted == nil { ended("not wanted", failed: false) }
            return
        }
        player.showQuality(wanted)
        if task != nil {
            guard wanted != height else { return }
            // Its end leads back here.
            if player.isHighRes { player.endHighRes("other quality") } else { ended("other quality", failed: false) }
            return
        }
        if !Self.isAway { player.tellPowerBlock() }
        guard player.highResBlock == nil, !Self.isAway,
              ProcessInfo.processInfo.thermalState != .critical else { return }
        // It gave way before: the network has to have room again.
        guard feed.drops == 0 || (feed.mayStart() && player.isWellBuffered) else { return retryLater() }
        start(videoId, wanted)
    }

    private func retryLater() {
        retryTask?.cancel()
        retryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            self?.consider()
        }
    }

    /// The page loads more slowly than the video plays. The normal stream can adapt to that.
    private func giveWay(_ reason: String, _ height: Int) {
        feed.dropped(from: height, offered: player.highQualities)
        log("gives way (\(reason)) with \(filled / 1_000)s left, drops=\(feed.drops) " +
            "next=\(feed.isOver ? "none" : "\(feed.ceiling ?? 0)p")", level: "warn")
        if feed.isOver { player.highResTooSlow(height) }
        leave(reason, failed: false)
    }

    @objc private func left() {
        wasAway = true
        // Not there yet: the page sleeps now. A start from its data fails, and is made again on return.
        if task != nil, !player.isHighRes { ended("app in background", failed: false) }
    }

    @objc private func returned() {
        // Also after a glance at the notifications.
        guard wasAway else { return }
        wasAway = false
        // The page starts again from what it had.
        lastNews = Date()
        failedVideo = nil
        player.refreshOffers()
        consider()
    }

    private func start(_ videoId: String, _ height: Int) {
        do {
            stream = try HighResStream(height: height) { [weak self] text in
                Task { @MainActor [weak self] in self?.log(text) }
            }
        } catch { return log("no room for the stream: \(error.localizedDescription)", level: "error") }
        stream?.begin = player.playhead
        self.height = height
        filled = 0
        feed.started()
        lastNews = Date()
        task = Task { [weak self] in await self?.run(videoId, height) }
    }

    /// The normal stream plays again, or the video is gone.
    private func ended(_ reason: String, failed: Bool) {
        guard task != nil else { return }
        player.cancelHighResStart()
        task?.cancel()
        task = nil
        standInFrom = nil
        standInRun += 1
        stream?.stop()
        stream = nil
        webViewProvider()?.evaluateJavaScript("window.__onlyuMediaTap&&window.__onlyuMediaTap.endFeed()")
        log("ended (\(reason)) thermal=\(Self.thermal)", level: failed ? "warn" : "info")
        if failed {
            failedVideo = player.videoId
            // Off screen it is tried again on return.
            if !Self.isAway { player.highResFailed(height) }
            return
        }
        Task { [weak self] in self?.consider() }
    }

    /// Back to the normal stream, without a break if it can be.
    private func leave(_ reason: String, failed: Bool) {
        if player.isHighRes { player.endHighRes(reason, failed: failed) } else { ended(reason, failed: failed) }
    }

    // MARK: In place of YouTube's stream

    /// The video from the page's data at `time`, once there is enough to begin. Nil if the page can't,
    /// or it is no longer wanted.
    private func startStandIn(_ videoId: String, at time: Double) async -> URL? {
        guard Self.isSupported, videoId.isYouTubeVideoID else { return nil }
        ended("replaced", failed: false)
        standInFrom = time
        filled = 0
        feed = HighResFeedPolicy()
        feedVideo = videoId
        standInRun += 1
        let run = standInRun
        func isCurrent() -> Bool { !Task.isCancelled && run == standInRun }
        // So that `ended` knows there is something to end.
        task = Task {}
        let limit = NativeStandIn.height(isGenerous: diagnostics.network.state.isGenerous)
        let since = Date()
        var height: Int?
        while height == nil {
            height = (await page("best('\(videoId)',\(limit))") as? NSNumber)?.intValue
            guard isCurrent() else { return nil }
            guard Date().timeIntervalSince(since) < NativeStartLimit.pageData else {
                ended("the page didn't get to the video", failed: false)
                return nil
            }
            if height == nil { try? await Task.sleep(for: .milliseconds(50)) }
        }
        guard let height else { return nil }
        do {
            let stream = try HighResStream(height: height) { [weak self] text in
                Task { @MainActor [weak self] in self?.log(text) }
            }
            stream.begin = time
            self.stream = stream
            self.height = height
            let url = try await stream.serve()
            guard isCurrent() else { stream.stop(); return nil }
            let asked = await page("load('\(videoId)',\(time),\(height))") as? String
            guard isCurrent() else { return nil }
            guard let asked else {
                ended("the page can't load this video for it", failed: false)
                return nil
            }
            log("stands in from \(Int(time))s, asked for \(asked)")
            var fedAt = Date()
            while true {
                let state = stream.state(from: Int(time * 1_000), ahead: 30_000)
                if state.hasHeads, state.filled > 0 { break }
                // A seek starts a part that got lost again.
                if let missing = state.missing, Date().timeIntervalSince(fedAt) > 2 {
                    fedAt = Date()
                    _ = await page("feed(\(Double(missing) / 1_000),true)")
                }
                try? await Task.sleep(for: .milliseconds(30))
                guard isCurrent() else { return nil }
            }
            lastNews = Date()
            wayBack = NativeStandIn.Return()
            task = Task { [weak self] in await self?.keepStandInFed(videoId, height, stream) }
            return url
        } catch {
            if isCurrent() { ended("no stream: \(error.localizedDescription)", failed: false) }
            return nil
        }
    }

    /// Once a second, until YouTube's own stream takes over or the video is closed.
    private func keepStandInFed(_ videoId: String, _ height: Int, _ stream: HighResStream) async {
        var tick = 0
        var reloads = 0
        var last = (missing: -1, received: 0)
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled, let from = standInFrom else { return }
            tick += 1
            let isShown = player.isStandIn
            // Without another stream to go to, more has to be there for when the phone is locked.
            let ahead = player.hasNormalStream ? self.ahead : diagnostics.network.state.isGenerous ? 300_000 : 90_000
            let state = stream.state(from: Int((isShown ? player.playhead : from) * 1_000), ahead: ahead)
            filled = state.filled
            let seconds = Double(state.filled) / 1_000
            let rate = max(1, player.currentRate)
            if tick <= 10 ? tick % 2 == 0 : tick % 10 == 0 {
                log("stand-in \(state.size) \(player.playbackText) ahead=\(Int(seconds))s waiting=\(state.waiting) " +
                    "disk=\(state.bytes / 1_048_576)MB reloads=\(reloads) away=\(Self.isAway ? 1 : 0) thermal=\(Self.thermal)")
            }

            if isShown, player.hasNormalStream {
                if Self.isAway {
                    if !state.reachesEnd, seconds < Self.reserve / 1_000 * rate { player.endHighRes("off screen, \(Int(seconds))s left") }
                } else if let reason = feed.reasonToLeave(
                    filled: seconds, reachesEnd: state.reachesEnd, rate: player.currentRate, isPlaying: player.isPlaying,
                    isWaiting: player.isWaiting, sinceSeek: player.sinceSeek) {
                    player.endHighRes(reason)
                } else if player.isPlaying, !state.reachesEnd, wayBack.isDue(filled: seconds) {
                    // With all of it there, it needs nothing else.
                    player.returnToNormal()
                }
            } else if isShown, Self.isAway, player.isPlaying, !state.reachesEnd, seconds < 2 * rate {
                return player.standInRanDry()
            }

            if last != (state.missing ?? -1, state.received) || state.missing == nil { lastNews = Date() }
            last = (state.missing ?? -1, state.received)
            guard let missing = state.missing else { reloads = 0; continue }
            if Self.isAway {
                // It may be awake, as long as there is sound. Nothing waits for its answer.
                lastNews = Date()
                feed.rest()
                webViewProvider()?.evaluateJavaScript("window.__onlyuMediaTap&&window.__onlyuMediaTap.feed(\(Double(missing) / 1_000),false)",
                                                         completionHandler: nil)
                continue
            }
            let quiet = Date().timeIntervalSince(lastNews)
            if quiet > (seconds < 20 ? 6 : 12) {
                if reloads == 3 { return player.standInFailed("the page stopped sending") }
                reloads += 1
                lastNews = Date()
                log("nothing for \(Int(quiet))s, loading again at \(missing / 1_000)s", level: "warn")
                _ = await page("load('\(videoId)',\(Double(missing) / 1_000),\(height))")
            } else {
                _ = await page("feed(\(Double(missing) / 1_000),\(quiet > 4))")
            }
        }
    }

    // MARK: Keeping it fed

    private func run(_ videoId: String, _ height: Int) async {
        guard let stream else { return }
        let url: URL
        do { url = try await stream.serve() } catch { return ended("server failed: \(error)", failed: true) }
        guard !Task.isCancelled else { return }
        guard let asked = await page("load('\(videoId)',\(player.playhead),\(height))") as? String else {
            guard !Task.isCancelled else { return }
            return ended("the page can't load this video for it", failed: true)
        }
        log("asked the page at \(Int(player.playhead))s for \(asked)")
        let startedAt = Date()
        var last = (missing: -1, received: 0)
        var reloads = 0
        var tick = 0
        var lowest = Int.max
        var isLeaving = false
        #if DEBUG && targetEnvironment(simulator)
        // No VP9 decoder here: a player on the Mac takes the stream instead. `ONLYU_HIGHRES_SWAP=1` swaps
        // anyway, to see it fail; `same` moves to a second copy of the normal stream, to see it work.
        let swapMode = ProcessInfo.processInfo.environment["ONLYU_HIGHRES_SWAP"]
        let isDry = swapMode == nil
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
            let ahead = ahead
            let state = stream.state(from: from, ahead: ahead)
            filled = state.filled
            if player.isHighRes { lowest = min(lowest, state.reachesEnd ? ahead : state.filled) }
            let report = "\(player.isHighRes ? "high-res" : "waiting") \(player.playbackText) ahead=\(state.filled / 1_000)s " +
                "lowest=\(lowest == .max ? "-" : "\(lowest / 1_000)")s waiting=\(state.waiting) disk=\(state.bytes / 1_048_576)MB " +
                "got=\(state.received / 1_048_576)MB reloads=\(reloads) thermal=\(Self.thermal) mem=\(Self.memory)"

            if Self.isAway {
                // The page may be asleep, so nothing here waits for it.
                lastNews = Date()
                feed.rest()
                if tick % 5 == 0 { log("away \(report)") }
                if !state.reachesEnd, Double(state.filled) < Self.reserve * max(1, player.currentRate) {
                    player.endHighRes("off screen, \(state.filled / 1_000)s left")
                }
                continue
            }
            if ProcessInfo.processInfo.thermalState == .critical { leave("too hot", failed: true); continue }
            // Not playing it yet, so there is nothing to switch back from.
            if !player.isHighRes, let block = player.powerBlock { return ended(block, failed: false) }
            if player.isHighRes {
                // The normal stream needs the network now.
                if isLeaving { continue }
                if let reason = feed.reasonToLeave(
                    filled: Double(state.filled) / 1_000, reachesEnd: state.reachesEnd, rate: player.currentRate,
                    isPlaying: player.isPlaying, isWaiting: player.isWaiting, sinceSeek: player.sinceSeek) {
                    isLeaving = true
                    giveWay(reason, height)
                    continue
                }
            } else if !isDry, !player.isHighRes, player.highResBlock == nil,
                      feed.isTooSlow(filled: Double(state.filled) / 1_000, reachesEnd: state.reachesEnd,
                                     isPlaying: player.isPlaying) {
                giveWay("too slow to begin", height)
                return
            }
            if !state.hasHeads {
                if Date().timeIntervalSince(startedAt) > 25 { return ended("the page sent nothing in \(height)p", failed: true) }
                if tick % 3 == 0 { _ = await page("askQuality(\(height))") }
            }
            if last != (state.missing ?? -1, state.received) || state.missing == nil { lastNews = Date() }
            last = (state.missing ?? -1, state.received)
            let quiet = Date().timeIntervalSince(lastNews)

            var web = ""
            if state.hasHeads, let missing = state.missing {
                // Sooner when little is left, as after a time off screen.
                if quiet > (state.filled < 20_000 && player.isHighRes ? 6 : 12) {
                    if reloads == 3 { leave("the page stopped sending", failed: true); continue }
                    reloads += 1
                    lastNews = Date()
                    log("nothing for \(Int(quiet))s, loading again at \(missing / 1_000)s", level: "warn")
                    _ = await page("load('\(videoId)',\(Double(missing) / 1_000),\(height))")
                } else if let text = await page("feed(\(Double(missing) / 1_000),\(quiet > 4))") as? String,
                          let stats = try? JSONDecoder().decode(Stats.self, from: Data(text.utf8)) {
                    web = " page=\(Int(stats.time))s+\(Int(stats.ahead)) \(stats.quality) paused=\(stats.paused ? 1 : 0) " +
                        "lost=\(stats.sent.dropped / 1_048_576)MB queued=\(stats.queued / 1_048_576)MB"
                }
            } else if state.hasHeads { reloads = 0 }
            guard !Task.isCancelled else { return }
            if !player.isHighRes, !isDry, !Self.isAway, player.highResBlock == nil, state.hasHeads,
               state.reachesEnd || Double(state.filled) >= feed.enough * 1_000 {
                #if DEBUG && targetEnvironment(simulator)
                player.startHighRes(swapMode == "same" ? player.streamURL ?? url : url)
                #else
                player.startHighRes(url)
                #endif
            }
            #if DEBUG && targetEnvironment(simulator)
            if isDry, !announced, state.hasHeads, Double(state.filled) >= feed.enough * 1_000 {
                announced = true
                log("URL \(url.absoluteString)")
            }
            #endif
            if tick <= 10 ? tick % 2 == 0 : tick % 10 == 0 { log("\(state.size) \(report)\(web)") }
        }
    }

    // MARK: The page

    struct Stats: Decodable {
        struct Sent: Decodable { let dropped: Int }
        let time, ahead: Double
        let paused: Bool
        let queued: Int
        let quality: String
        let sent: Sent
    }

    /// Nil also when the page doesn't answer: off screen it may sleep.
    private func page(_ call: String) async -> Any? {
        guard let webView = webViewProvider() else { return nil }
        return await withCheckedContinuation { continuation in
            var isDone = false
            func finish(_ value: Any?) {
                guard !isDone else { return }
                isDone = true
                continuation.resume(returning: value)
            }
            webView.evaluateJavaScript("(function(){try{return window.__onlyuMediaTap.\(call)}catch(e){return null}})()") { value, _ in
                finish(value)
            }
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(4))
                finish(nil)
            }
        }
    }

    /// The copies: buffer, type, first of an append, data. Or a WebM file's size and where its segments
    /// start, in milliseconds.
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.webView === webViewProvider(), let stream = receiver, let body = message.body as? [String: Any] else { return }
        if let size = (body["index"] as? NSNumber)?.intValue {
            guard let times = body["times"] as? [NSNumber] else { return }
            queue.async { stream.addIndex(fileSize: size, times: times.map(\.intValue)) }
            return
        }
        guard let track = (body["track"] as? NSNumber)?.intValue, let mime = body["mime"] as? String,
              let starts = body["starts"] as? Bool, let text = body["data"] as? String else { return }
        queue.async {
            if let data = Data(base64Encoded: text) { stream.add(track: track, mime: mime, data: data, starts: starts) }
        }
    }

    // MARK: Text

    static var thermal: String {
        switch ProcessInfo.processInfo.thermalState {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "SERIOUS"
        case .critical: return "CRITICAL"
        @unknown default: return "?"
        }
    }

    /// This app only; the page runs in WebKit's own processes.
    private static var memory: String {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return result == KERN_SUCCESS ? "\(info.phys_footprint / 1_048_576)MB" : "-"
    }
}
