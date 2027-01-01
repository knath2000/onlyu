#if ONLYU_NATIVE_VIDEO_SPIKE
import AVFoundation
import UIKit
import WebKit

/// Test W: can a video start from the data YouTube's page loads, and nothing else, and how fast? Only in
/// builds made with ONLYU_NATIVE_VIDEO_SPIKE (docs/TESTING.md §65).
///
/// Each run opens the video in a new page, as on a first tap. The page's own player stays paused.
@MainActor
final class NativePageDataTest {
    enum Way: CaseIterable {
        /// Copies from the first byte the page loads, in whatever size it sends.
        case first
        /// Lets the page load, then has it load the video again in this size.
        case again720, again1080

        var name: String {
            switch self {
            case .first: return "first"
            case .again720: return "again720"
            case .again1080: return "again1080"
            }
        }
        var height: Int { self == .again1080 ? 1080 : 720 }
    }

    private struct Result {
        let way: Way
        /// Seconds from the opening, and from asking the page for the video, to the first frame.
        var frame: Double?
        var fromAsk: Double?
    }

    private struct Page: Decodable {
        struct Track: Decodable { let mime: String; let bytes, appends: Int }
        struct Stats: Decodable { let encrypted: Bool; let ahead: Double; let quality: String; let tracks: [Track] }
        let shows: Bool
        let levels: [String]
        let before: Int
        let stats: Stats
    }

    static let videos = ["1YRxoM-JmvI", "9ChRW_7d1-o", "kHY92KN3Oaw", "uz_3dSU8rQo"]
    private static let limit = 20.0
    private static let playFor = 5.0

    private weak var browser: BrowserController?
    private let diagnostics: DiagnosticsStore
    private var task: Task<Void, Never>?
    var isRunning: Bool { task != nil }

    init(browser: BrowserController, diagnostics: DiagnosticsStore) {
        self.browser = browser
        self.diagnostics = diagnostics
    }

    private func log(_ message: String, level: String = "info") {
        diagnostics.appendLog(script: "page-data-test", level: level, message: "W " + message)
        #if targetEnvironment(simulator)
        print("page-data-test W \(message)")
        fflush(stdout)
        #endif
    }

    func stop() { task?.cancel() }

    func start(_ videos: [String]) {
        guard task == nil else { return diagnostics.setNativeVideoStatus("a test is already running") }
        guard NativeHighResPlayback.isSupported else { return diagnostics.setNativeVideoStatus("Test W needs iOS 26.2") }
        UIApplication.shared.isIdleTimerDisabled = true
        task = Task { [weak self] in
            await self?.run(videos.filter(\.isYouTubeVideoID))
            UIApplication.shared.isIdleTimerDisabled = false
            self?.task = nil
        }
    }

    private func run(_ videos: [String]) async {
        let player = AVPlayer()
        guard let browser, let screen = await ClipViewController.show(player, over: true) else {
            return log("no screen to show it on", level: "error")
        }
        PlaybackAudioSession.activateExclusive()
        var results: [Result] = []
        let ways = Way.allCases
        log("begins: \(videos.count) videos, \(ways.count) ways")
        for (number, videoId) in videos.enumerated() {
            for turn in ways.indices {
                guard !Task.isCancelled, !screen.isClosed, UIApplication.shared.applicationState != .background else { break }
                // Another way comes first each time, since the first load of a video is the slowest.
                let way = ways[(number + turn) % ways.count]
                screen.label.text = "Test W \(number * ways.count + turn + 1)/\(videos.count * ways.count): \(way.name)"
                results.append(await play(videoId, way, player, screen, browser))
            }
        }
        player.replaceCurrentItem(with: nil)
        browser.endPageDataTest()
        PlaybackAudioSession.restoreForeground()
        await screen.hide()
        for way in ways {
            let mine = results.filter { $0.way == way }
            let times = mine.compactMap(\.frame).sorted()
            let asked = mine.compactMap(\.fromAsk).sorted()
            log("SUMMARY \(way.name): started \(times.count)/\(mine.count), within 3 s \(times.filter { $0 <= 3 }.count), " +
                "median \(Self.text(Self.median(times))) (from asking \(Self.text(Self.median(asked)))), slowest \(Self.text(times.last))")
        }
        let started = results.filter { $0.frame != nil }.count
        diagnostics.setNativeVideoStatus("Test W: \(started)/\(results.count) started. Copy diagnostics")
    }

    private func play(_ videoId: String, _ way: Way, _ player: AVPlayer, _ screen: ClipViewController,
                      _ browser: BrowserController) async -> Result {
        var result = Result(way: way)
        let label = "\(videoId) \(way.name)"
        let stream: HighResStream
        do {
            stream = try HighResStream(height: way == .first ? nil : way.height) { [weak self] text in
                Task { @MainActor [weak self] in self?.log("\(label) \(text)") }
            }
        } catch {
            log("\(label) no room: \(error.localizedDescription)", level: "error")
            return result
        }
        guard let url = try? await stream.serve() else {
            stream.stop()
            log("\(label) no server", level: "error")
            return result
        }
        let opened = Date()
        var steps: [String] = []
        func since() -> Double { Date().timeIntervalSince(opened) }
        func mark(_ name: String) {
            if !steps.contains(where: { $0.hasPrefix(name + "=") }) { steps.append("\(name)=\(Self.text(since()))") }
        }
        browser.openForPageDataTest(videoId, stream: stream)
        defer {
            player.replaceCurrentItem(with: nil)
            stream.stop()
        }

        var asked: Double?
        var pinned = false
        var page: Page?
        var fedAt = Date.distantPast
        var item: AVPlayerItem?
        var last = 0
        var newsAt = Date()
        while !Task.isCancelled, !screen.isClosed, since() < Self.limit, result.frame == nil {
            try? await Task.sleep(for: .milliseconds(50))
            page = await look(videoId, copies: way == .first) ?? page
            if let page {
                mark("page")
                if page.stats.encrypted { break }
                if page.shows, !page.levels.isEmpty, asked == nil {
                    mark("asked")
                    asked = since()
                    _ = await tap(way == .first ? "askQuality(\(way.height))" : "load('\(videoId)',0,\(way.height))")
                }
            }
            if way == .first, !pinned, let taken = stream.takenHeight {
                pinned = true
                // The rest has to come in the size that was taken.
                if taken != way.height { _ = await tap("askQuality(\(taken))") }
            }
            let state = stream.state(from: 0, ahead: 30_000)
            if state.received > 0 { mark("bytes") }
            if state.received != last { last = state.received; newsAt = Date() }
            guard state.hasHeads else { continue }
            mark("heads")
            if state.filled > 0 { mark("data") }
            if item == nil {
                item = AVPlayerItem(url: url)
                player.replaceCurrentItem(with: item)
                player.playImmediately(atRate: 1)
            }
            if let missing = state.missing, Date().timeIntervalSince(fedAt) > 1 {
                fedAt = Date()
                _ = await tap("feed(\(Double(missing) / 1_000),\(Date().timeIntervalSince(newsAt) > 4))")
            }
            #if targetEnvironment(simulator)
            // No VP9 decoder here, so the data is as far as it gets.
            if state.filled > 0 { result.frame = since() }
            #else
            if item?.status == .failed { break }
            guard item?.status == .readyToPlay else { continue }
            mark("ready")
            // The clock has to run too: the layer could still show the video before.
            if screen.surface.playerLayer.isReadyForDisplay, player.currentTime().seconds > 0 { result.frame = since() }
            #endif
        }
        result.fromAsk = result.frame.flatMap { frame in asked.map { frame - $0 } }

        var played = "-"
        if result.frame != nil, let item {
            let from = Date()
            let start = player.currentTime().seconds
            while !Task.isCancelled, !screen.isClosed, Date().timeIntervalSince(from) < Self.playFor {
                try? await Task.sleep(for: .milliseconds(250))
                let state = stream.state(from: Int(max(0, player.currentTime().seconds) * 1_000), ahead: 30_000)
                if let missing = state.missing, Date().timeIntervalSince(fedAt) > 1 {
                    fedAt = Date()
                    _ = await tap("feed(\(Double(missing) / 1_000),false)")
                }
            }
            let access = item.accessLog()?.events.last
            played = "\(Self.text(player.currentTime().seconds - start)) of \(Self.text(Date().timeIntervalSince(from))) " +
                "stalls=\(access?.numberOfStalls ?? 0) dropped=\(access?.numberOfDroppedVideoFrames ?? 0)"
        }
        let state = stream.state(from: 0, ahead: 30_000)
        let error = (item?.error as NSError?).map { "\($0.domain)#\($0.code)" } ?? "-"
        // What the page itself loads tells whether every video comes as WebM.
        let formats = page?.stats.tracks.map { "\($0.mime) \($0.bytes / 1_000)kB" }.joined(separator: " + ") ?? "-"
        log("\(label) RESULT \(result.frame.map { "frame=\(Self.text($0))" } ?? "NO START") fromAsk=\(Self.text(result.fromAsk)) " +
            "\(steps.joined(separator: " ")) size=\(state.size) buffered=\(state.filled / 1_000)s got=\(state.received / 1_000)kB " +
            "played=\(played) error=\(error) encrypted=\(page?.stats.encrypted == true ? 1 : 0)",
            level: result.frame == nil ? "warn" : "info")
        log("\(label) page: \(formats); before=\(page?.before ?? -1) quality=\(page?.stats.quality ?? "-") levels=\(page?.levels.joined(separator: ",") ?? "-")")
        return result
    }

    // MARK: The page

    /// Keeps the page's player paused and, with `copies`, has everything it loads copied. `before` is what
    /// it had loaded by then.
    private func look(_ videoId: String, copies: Bool) async -> Page? {
        let text = await evaluate("""
        var t=window.__onlyuMediaTap,n=window.__onlyuNativePlayer,p=document.getElementById('movie_player');
        if(!t)return null;
        if(n&&!n.passive&&!n.held){n.held=1;n.setState('held');}
        if(t.before===undefined){t.before=JSON.parse(t.stats()).tracks.reduce(function(a,b){return a+b.appends},0);if(\(copies))t.start();}
        var d=p&&p.getVideoData?p.getVideoData():null;
        return JSON.stringify({shows:!!d&&d.video_id==='\(videoId)'&&typeof p.loadVideoById==='function',
          levels:p&&p.getAvailableQualityLevels?p.getAvailableQualityLevels()||[]:[],before:t.before,stats:JSON.parse(t.stats())});
        """) as? String
        return text.flatMap { try? JSONDecoder().decode(Page.self, from: Data($0.utf8)) }
    }

    private func tap(_ call: String) async -> Any? { await evaluate("return window.__onlyuMediaTap.\(call);") }

    private func evaluate(_ body: String) async -> Any? {
        guard let webView = browser?.watchWebView else { return nil }
        return await withCheckedContinuation { continuation in
            webView.evaluateJavaScript("(function(){try{\(body)}catch(e){return null}})()") { value, _ in
                continuation.resume(returning: value)
            }
        }
    }

    // MARK: Text

    private static func text(_ value: Double?) -> String { value.map { String(format: "%.2f", $0) } ?? "-" }
    private static func median(_ sorted: [Double]) -> Double? { sorted.isEmpty ? nil : sorted[sorted.count / 2] }
}
#endif
