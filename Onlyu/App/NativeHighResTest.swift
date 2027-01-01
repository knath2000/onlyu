#if ONLYU_NATIVE_VIDEO_SPIKE
import AVFoundation
import UIKit
import VideoToolbox

/// Test V: can AVPlayer play VP9 smoothly here? Synthetic clips, no YouTube. Only in builds made with
/// ONLYU_NATIVE_VIDEO_SPIKE (docs/TESTING.md §54).
@MainActor
final class NativeHighResTest {
    private let diagnostics: DiagnosticsStore
    private var task: Task<Void, Never>?
    private var screen: ClipViewController?
    var isRunning: Bool { task != nil }

    init(diagnostics: DiagnosticsStore) { self.diagnostics = diagnostics }

    func stop() {
        guard let task else { return }
        task.cancel()
        log("stopping")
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
                log("\(label) thermal=\(NativeHighResPlayback.thermal) at \(Int(time))s", level: "warn")
            }
            let rate = item.tracks.map { Double($0.currentVideoFrameRate) }.max() ?? 0
            if tick > 3, UIApplication.shared.applicationState == .active { lowestRate = min(lowestRate, rate) }
            let access = item.accessLog()?.events.last
            let text = "\(clip.name)  \(Int(time))/\(seconds)s  \(Self.short(rate)) fps  " +
                "dropped \(access?.numberOfDroppedVideoFrames ?? 0)  stalls \(access?.numberOfStalls ?? 0)  \(NativeHighResPlayback.thermal)"
            screen.label.text = text
            if tick % 5 == 0, tick <= 10 || tick % 30 == 0 {
                log("\(label) t=\(Int(time)) fps=\(Self.short(rate)) size=\(Int(item.presentationSize.width))x\(Int(item.presentationSize.height)) " +
                    "dropped=\(access?.numberOfDroppedVideoFrames ?? 0) stalls=\(access?.numberOfStalls ?? 0) " +
                    "thermal=\(NativeHighResPlayback.thermal) pip=\(screen.surface.isPiPActive ? 1 : 0) app=\(Self.appState)")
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
        screen = await ClipViewController.show(player)
        return screen
    }

    private func hide(_ screen: ClipViewController) async { await screen.hide() }

    // MARK: Text

    private static func short(_ value: Double) -> String { String(format: "%.1f", value) }
    private static var appState: String {
        switch UIApplication.shared.applicationState {
        case .active: return "active"
        case .inactive: return "inactive"
        case .background: return "background"
        @unknown default: return "?"
        }
    }
}

/// The tests' screen: the picture, its numbers, Picture in Picture and Close.
final class ClipViewController: UIViewController {
    let surface = NativePlayerSurface()
    let label = UILabel()
    private(set) var isClosed = false

    init() {
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// `over`: the web pages stay in the window behind it, so they don't rest.
    static func show(_ player: AVPlayer, over: Bool = false) async -> ClipViewController? {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        guard let root = scene?.keyWindow?.rootViewController else { return nil }
        if root.presentedViewController != nil {
            await withCheckedContinuation { done in root.dismiss(animated: true) { done.resume() } }
        }
        let screen = ClipViewController()
        if over { screen.modalPresentationStyle = .overFullScreen }
        screen.surface.attach(player)
        await withCheckedContinuation { done in root.present(screen, animated: false) { done.resume() } }
        return screen
    }

    func hide() async {
        surface.tearDown()
        guard presentingViewController != nil else { return }
        await withCheckedContinuation { done in dismiss(animated: false) { done.resume() } }
    }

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
