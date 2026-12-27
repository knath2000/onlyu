#if ONLYU_NATIVE_VIDEO_SPIKE
import AVFoundation
import UIKit
import VideoToolbox
import WebKit

/// Two measurements for 1440p/2160p in the native player (docs/PLAN.md, "Native 4K test"). Only in
/// builds made with ONLYU_NATIVE_VIDEO_SPIKE.
///
///  - Test V: can AVPlayer play VP9 smoothly here? Synthetic clips, no YouTube.
///  - Test C: could the page's own video data feed it? Copies are counted and thrown away.
@MainActor
final class NativeHighResTest: NSObject, WKScriptMessageHandler {
    static let tapHandlerName = "onlyuTap"

    private let webViewProvider: () -> WKWebView?
    private let presentation: () -> String
    private let diagnostics: DiagnosticsStore
    private var task: Task<Void, Never>?
    private var screen: ClipViewController?
    private var received = 0
    private var badMessages = 0
    /// Test D takes the copies instead: buffer, type, first of an append, data.
    var onPiece: ((Int, String, Bool, String) -> Void)?
    /// A WebM file's size and where its segments start, in milliseconds.
    var onIndex: ((Int, [Int]) -> Void)?

    var isRunning: Bool { task != nil }

    init(webViewProvider: @escaping () -> WKWebView?, presentation: @escaping () -> String,
         diagnostics: DiagnosticsStore) {
        self.webViewProvider = webViewProvider
        self.presentation = presentation
        self.diagnostics = diagnostics
    }

    func stop() {
        guard let task else { return }
        task.cancel()
        log("stopping")
    }

    /// On iOS a player made before this never takes VP9 (`-11848`), so it runs before there is one.
    /// The Mac has no such limit.
    static func registerDecoder() {
        guard #available(iOS 26.2, *) else { return }
        VTRegisterSupplementalVideoDecoderIfAvailable(kCMVideoCodecType_VP9)
    }

    private func log(_ message: String, level: String = "info") {
        diagnostics.appendLog(script: "highres-test", level: level, message: message)
        #if DEBUG && targetEnvironment(simulator)
        print("highres-test \(message)")
        fflush(stdout)
        #endif
    }

    private func status(_ text: String) { diagnostics.setNativeVideoStatus(text) }

    private func run(_ work: @escaping @MainActor () async -> Void) {
        guard task == nil else { status("a test is already running"); return }
        task = Task { [weak self] in
            await work()
            UIApplication.shared.isIdleTimerDisabled = false
            self?.task = nil
        }
        // Heat and smoothness over minutes: the screen has to stay on.
        UIApplication.shared.isIdleTimerDisabled = true
    }

    static var thermal: String {
        switch ProcessInfo.processInfo.thermalState {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "SERIOUS"
        case .critical: return "CRITICAL"
        @unknown default: return "?"
        }
    }

    // MARK: Test V

    /// `names`: which clips, by name. Each plays for `seconds`, then one seek is timed.
    func startClips(_ names: [String], seconds: Int = 288) {
        run { [weak self] in
            guard let self else { return }
            if #available(iOS 26.2, *) {
                self.log("V vp9 decoder asked for at launch; hardware=\(VTIsHardwareDecodeSupported(kCMVideoCodecType_VP9) ? 1 : 0)")
            } else {
                self.log("V needs iOS 26.2", level: "warn")
            }
            for clip in LoopbackClipServer.Clip.all where names.contains(clip.name) && !Task.isCancelled {
                await self.play(clip, seconds: seconds)
            }
            self.status("Test V finished")
        }
    }

    private func play(_ clip: LoopbackClipServer.Clip, seconds: Int) async {
        let label = "V \(clip.name)"
        guard Bundle.main.url(forResource: "vp9-\(clip.name)-init", withExtension: "mp4") != nil else {
            log("\(label) clip missing: install with scripts/run-device.sh", level: "error")
            return
        }
        // The stream is longer than the run, so the seek at the end has somewhere to go.
        let server = LoopbackClipServer(clip: clip, seconds: 320) { name in
            let parts = name.split(separator: ".")
            return Bundle.main.url(forResource: String(parts[0]), withExtension: String(parts[1]))
        }
        defer { server.stop() }
        let url: URL
        do { url = try await server.start() } catch {
            log("\(label) server failed: \(error)", level: "error")
            return
        }
        let item = AVPlayerItem(url: url)
        let player = AVPlayer(playerItem: item)
        guard let screen = await showScreen(player) else {
            log("\(label) no screen to show it on", level: "error")
            return
        }
        defer { self.screen = nil }

        let asked = Date()
        while item.status == .unknown, Date().timeIntervalSince(asked) < 15, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(50))
        }
        guard item.status == .readyToPlay else {
            let error = item.error as NSError?
            log("\(label) RESULT rejected status=\(item.status.rawValue) error=\(error?.domain ?? "-")#\(error?.code ?? 0)",
                level: "error")
            await hide(screen)
            return
        }
        player.play()
        log("\(label) ready after \(Self.short(Date().timeIntervalSince(asked)))s")

        var lowestRate = Double.greatestFiniteMagnitude
        var worstThermal = ProcessInfo.processInfo.thermalState
        var tick = 0
        var frozen = 0
        var before = 0.0
        while !Task.isCancelled, !screen.isClosed, item.status != .failed, player.currentTime().seconds < Double(seconds) {
            try? await Task.sleep(for: .seconds(1))
            tick += 1
            let time = player.currentTime().seconds
            if time - before < 0.5 { frozen += 1 }
            before = time
            if frozen > 30 { break }
            if ProcessInfo.processInfo.thermalState.rawValue > worstThermal.rawValue {
                worstThermal = ProcessInfo.processInfo.thermalState
                log("\(label) thermal=\(Self.thermal) at \(Int(time))s", level: "warn")
            }
            let rate = item.tracks.map { Double($0.currentVideoFrameRate) }.max() ?? 0
            if tick > 3, UIApplication.shared.applicationState == .active { lowestRate = min(lowestRate, rate) }
            let access = item.accessLog()?.events.last
            let text = "\(clip.name)  \(Int(time))/\(seconds)s  \(Self.short(rate)) fps  " +
                "dropped \(access?.numberOfDroppedVideoFrames ?? 0)  stalls \(access?.numberOfStalls ?? 0)  \(Self.thermal)"
            screen.label.text = text
            if tick % 5 == 0, tick <= 10 || tick % 30 == 0 {
                log("\(label) t=\(Int(time)) fps=\(Self.short(rate)) size=\(Int(item.presentationSize.width))x\(Int(item.presentationSize.height)) " +
                    "dropped=\(access?.numberOfDroppedVideoFrames ?? 0) stalls=\(access?.numberOfStalls ?? 0) " +
                    "thermal=\(Self.thermal) pip=\(screen.surface.isPiPActive ? 1 : 0) app=\(Self.appState)")
            }
        }
        let played = player.currentTime().seconds
        let access = item.accessLog()?.events.last
        let dropped = access?.numberOfDroppedVideoFrames ?? 0
        let share = played > 0 ? Double(dropped) / (played * Double(clip.fps)) * 100 : 0
        let end = Task.isCancelled || screen.isClosed ? "stopped" : item.status == .failed ? "FAILED" : frozen > 30 ? "FROZEN" : "finished"
        var seek = "-"
        if end == "finished" {
            let from = Date()
            await player.seek(to: CMTime(seconds: 61, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
            while player.currentTime().seconds < 61.2, Date().timeIntervalSince(from) < 10 {
                try? await Task.sleep(for: .milliseconds(20))
            }
            seek = "\(Self.short(Date().timeIntervalSince(from)))s"
        }
        log("\(label) RESULT \(end) played=\(Int(played))s dropped=\(dropped) (\(String(format: "%.2f", share))%) " +
            "stalls=\(access?.numberOfStalls ?? 0) slow-seconds=\(frozen) lowest-fps=\(lowestRate < 1000 ? Self.short(lowestRate) : "-") " +
            "seek=\(seek) worst-thermal=\(worstThermal.rawValue) error=\((item.error as NSError?).map { "\($0.domain)#\($0.code)" } ?? "-")")
        status("\(label) \(end): dropped \(dropped), stalls \(access?.numberOfStalls ?? 0)")
        player.pause()
        if screen.isClosed { task?.cancel() }
        await hide(screen)
    }

    /// Over everything, once the diagnostics sheet has gone.
    private func showScreen(_ player: AVPlayer) async -> ClipViewController? {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        guard let root = scene?.keyWindow?.rootViewController else { return nil }
        if root.presentedViewController != nil {
            await withCheckedContinuation { done in root.dismiss(animated: true) { done.resume() } }
        }
        let screen = ClipViewController()
        screen.surface.attach(player)
        self.screen = screen
        await withCheckedContinuation { done in root.present(screen, animated: false) { done.resume() } }
        return screen
    }

    private func hide(_ screen: ClipViewController) async {
        screen.surface.tearDown()
        guard screen.presentingViewController != nil else { return }
        await withCheckedContinuation { done in screen.dismiss(animated: false) { done.resume() } }
    }

    // MARK: Test C

    /// The web player has to be playing `videoId` already. Phases: count only, copy, copy across a
    /// seek, then paused.
    func startCopy(minutes: Double = 10) {
        run { [weak self] in
            guard let self else { return }
            self.received = 0
            self.badMessages = 0
            guard await self.page("typeof window.__onlyuMediaTap") as? String == "object" else {
                self.log("C no tap on this page: close the video, reopen it and try again", level: "error")
                self.status("Test C: reopen the video first")
                return
            }
            let quality = await self.page("window.__onlyuMediaTap.askQuality()") as? String
            self.log("C asked for quality: \(quality ?? "page has no such function; use the web quality menu")")
            // Time for the switch, and to pick a quality by hand if that failed.
            // A run under a minute is a check of the test itself.
            let quick = minutes < 1
            await self.watch("settle", seconds: quick ? 6 : 20, every: quick ? 3 : 10)
            await self.watch("count", seconds: quick ? 6 : 40, every: quick ? 3 : 10)
            _ = await self.page("window.__onlyuMediaTap.start()")
            await self.watch("copy", seconds: minutes * 60, every: quick ? 3 : 10)
            if !Task.isCancelled {
                _ = await self.page("window.__onlyuMediaTap.seekBy(60)")
                await self.watch("seek", seconds: quick ? 8 : 20, every: 2)
            }
            if !Task.isCancelled {
                _ = await self.page("document.querySelector('video.html5-main-video').pause()")
                await self.watch("paused", seconds: quick ? 9 : 40, every: quick ? 3 : 10)
            }
            _ = await self.page("window.__onlyuMediaTap.stop()")
            self.log("C RESULT \(Task.isCancelled ? "stopped" : "finished") received=\(Self.megabytes(self.received)) " +
                     "bad=\(self.badMessages) thermal=\(Self.thermal)")
            self.status("Test C finished: received \(Self.megabytes(self.received))")
        }
    }

    private func watch(_ phase: String, seconds: Double, every: Double = 10) async {
        let started = Date()
        var lowestAhead = Double.greatestFiniteMagnitude
        var lastBytes = received
        var slowest = 0.0
        while !Task.isCancelled, Date().timeIntervalSince(started) < seconds {
            try? await Task.sleep(for: .seconds(every))
            let asked = Date()
            let text = await page("window.__onlyuMediaTap.stats()") as? String
            let delay = Date().timeIntervalSince(asked)
            slowest = max(slowest, delay)
            guard let text, let stats = try? JSONDecoder().decode(Stats.self, from: Data(text.utf8)) else {
                log("C \(phase) no answer from the page after \(Self.short(delay))s app=\(Self.appState)", level: "warn")
                continue
            }
            lowestAhead = min(lowestAhead, stats.ahead)
            // In lock or a long run these lines are the evidence, but the log only keeps 300.
            let elapsed = Date().timeIntervalSince(started)
            if elapsed < 30 || seconds <= 60 || Int(elapsed / every) % 3 == 0 || Self.appState != "active" {
                log("C \(phase) \(Int(elapsed))s t=\(Int(stats.time)) \(stats.width)x\(stats.height) q=\(stats.quality) " +
                    "ahead=\(Self.short(stats.ahead)) paused=\(stats.paused ? 1 : 0) muted=\(stats.muted ? 1 : 0) " +
                    "drop=\(stats.droppedFrames)/\(stats.frames) got=\(Self.megabytes(received - lastBytes)) " +
                    "sent=\(Self.megabytes(stats.sent.bytes)) lost=\(Self.megabytes(stats.sent.dropped)) queued=\(Self.megabytes(stats.queued)) " +
                    "sendMax=\(Int(stats.sent.maxMs))ms copyMax=\(Self.short(stats.copyMs))ms ask=\(Self.short(delay))s " +
                    "thermal=\(Self.thermal) mem=\(Self.memory) view=\(presentation()) app=\(Self.appState)")
            }
            lastBytes = received
            status("C \(phase) \(Int(elapsed))/\(Int(seconds))s \(stats.height)p ahead \(Int(stats.ahead))s")
            if elapsed + every > seconds || (phase == "settle" && elapsed <= every) {
                for track in stats.tracks {
                    log("C \(phase) track \(track.index) \(track.mime) via \(track.source) appends=\(track.appends) " +
                        "bytes=\(Self.megabytes(track.bytes)) cues=\(track.cues ? 1 : 0) " +
                        "kinds=\(track.kinds.sorted { $0.key < $1.key }.map { "\($0.key):\($0.value)" }.joined(separator: ","))")
                }
                log("C \(phase) src=\(stats.src) workers=\(stats.workers) encrypted=\(stats.encrypted ? 1 : 0)")
            }
        }
        log("C \(phase) SUMMARY lowest-ahead=\(lowestAhead < 1e6 ? Self.short(lowestAhead) : "-")s slowest-answer=\(Self.short(slowest))s")
    }

    struct Stats: Decodable {
        struct Sent: Decodable { let bytes, messages, dropped: Int; let maxMs: Double }
        struct Track: Decodable {
            let index: Int
            let mime, source: String
            let bytes, appends: Int
            let kinds: [String: Int]
            let cues: Bool
        }
        let time, ahead, copyMs: Double
        let paused, muted, encrypted, hidden: Bool
        let width, height, frames, droppedFrames, workers, queued: Int
        let quality, src: String
        let sent: Sent
        let tracks: [Track]
    }

    private func page(_ script: String) async -> Any? {
        guard let webView = webViewProvider() else { return nil }
        return await withCheckedContinuation { done in
            webView.evaluateJavaScript("(function(){try{return \(script)}catch(e){return null}})()") { value, _ in
                done.resume(returning: value)
            }
        }
    }

    /// A copied piece: decoded as the real thing would have to, counted and dropped.
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if let body = message.body as? [String: Any], let size = (body["index"] as? NSNumber)?.intValue {
            guard message.webView === webViewProvider(), let times = body["times"] as? [NSNumber] else { return }
            onIndex?(size, times.map(\.intValue))
            return
        }
        if let onPiece {
            guard message.webView === webViewProvider(), let body = message.body as? [String: Any],
                  let track = (body["track"] as? NSNumber)?.intValue, let mime = body["mime"] as? String,
                  let starts = body["starts"] as? Bool, let text = body["data"] as? String else { return }
            onPiece(track, mime, starts, text)
            return
        }
        guard isRunning, message.webView === webViewProvider(), let body = message.body as? [String: Any],
              let text = body["data"] as? String, let bytes = (body["bytes"] as? NSNumber)?.intValue,
              let data = Data(base64Encoded: text), data.count == bytes else {
            badMessages += 1
            return
        }
        received += data.count
    }

    // MARK: Text

    private static func short(_ value: Double) -> String { String(format: "%.1f", value) }
    private static func megabytes(_ bytes: Int) -> String { String(format: "%.1fMB", Double(bytes) / 1_048_576) }

    private static var appState: String {
        switch UIApplication.shared.applicationState {
        case .active: return "active"
        case .inactive: return "inactive"
        case .background: return "background"
        @unknown default: return "?"
        }
    }

    /// This app only; the page runs in WebKit's own processes.
    static var memory: String {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return result == KERN_SUCCESS ? megabytes(Int(info.phys_footprint)) : "-"
    }
}

/// Test V's screen: the picture, its numbers, Picture in Picture and Close.
private final class ClipViewController: UIViewController {
    let surface = NativePlayerSurface()
    let label = UILabel()
    private(set) var isClosed = false

    init() {
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .allButUpsideDown }
    override var prefersHomeIndicatorAutoHidden: Bool { true }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        surface.frame = view.bounds
        surface.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(surface)
        label.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        label.textColor = .white
        label.numberOfLines = 0
        label.text = "Starting…"
        let pip = UIButton(type: .system, primaryAction: UIAction(title: "PiP") { [weak self] _ in self?.surface.togglePiP() })
        let close = UIButton(type: .system, primaryAction: UIAction(title: "Close") { [weak self] _ in self?.isClosed = true })
        let row = UIStackView(arrangedSubviews: [label, pip, close])
        row.spacing = 16
        row.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(row)
        for button in [pip, close] { button.setContentCompressionResistancePriority(.required, for: .horizontal) }
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            row.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),
            row.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -8)
        ])
    }
}
#endif
