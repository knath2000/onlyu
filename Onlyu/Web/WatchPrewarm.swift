import Network
import UIKit
import WebKit

/// Loads a hidden home page into the watch web view shortly after launch, so that the first video
/// opens inside it. One automatic attempt per launch, on Wi-Fi and cellular alike
/// (`PrewarmPolicy`). It decides when; `BrowserController` owns the web view.
@MainActor
final class WatchPrewarm {
    private enum State: Equatable {
        case idle
        case scheduled
        case loading
        case ready
        case released
        case failed
        case cancelled(String)
        case disabled
        case skipped(String)

        var text: String {
            switch self {
            case .idle: return "idle"
            case .scheduled: return "scheduled"
            case .loading: return "loading"
            case .ready: return "ready"
            case .released: return "released"
            case .failed: return "failed"
            case .disabled: return "disabled"
            case let .cancelled(reason): return "cancelled (\(reason))"
            case let .skipped(reason): return "skipped (\(reason))"
            }
        }
    }

    private static let delay: TimeInterval = 1.7
    private static let timeout: TimeInterval = 10.0

    /// Loads the page and returns its navigation.
    var loadShell: (() -> WKNavigation?)?
    /// The page didn't load and is of no use.
    var discardShell: (() -> Void)?

    private let diagnostics: DiagnosticsStore
    private let override = PrewarmPolicy.override(ProcessInfo.processInfo.environment["ONLYU_WATCH_PREWARM"])
    private var state: State = .idle {
        didSet { diagnostics.setWatchPrewarmStatus(state.text) }
    }
    /// True once a user open has taken over the prewarmed page, so a later memory warning is
    /// reported as releasing the retained watch view rather than the prewarm shell.
    private var consumed = false
    private var startedAt = Date()
    private var monitor: NWPathMonitor?
    /// The wait before loading, then the limit on loading.
    private var timer: Task<Void, Never>?
    /// Kept after a cancel, so a late commit or failure isn't taken for the video's own load.
    private var navigation: WKNavigation?

    init(diagnostics: DiagnosticsStore) {
        self.diagnostics = diagnostics
    }

    var statusText: String { state.text }
    var isLoading: Bool { state == .loading }

    func owns(_ navigation: WKNavigation?) -> Bool {
        self.navigation != nil && navigation === self.navigation
    }

    /// The browse page has loaded. Any state other than `idle` is final for this launch.
    func attempt() {
        guard state == .idle, monitor == nil else { return }
        if let reason = PrewarmPolicy.skipReason(override: override, isActive: isAppActive, network: nil) {
            skip(reason)
            return
        }
        let monitor = NWPathMonitor()
        self.monitor = monitor
        monitor.pathUpdateHandler = { [weak self, weak monitor] path in
            MainActor.assumeIsolated {
                guard let self, let monitor, self.monitor === monitor else { return }
                self.networkChanged(PrewarmPolicy.Network(path))
            }
        }
        monitor.start(queue: .main)
    }

    /// A user open takes over at once: a scheduled or loading page is cancelled and the video is
    /// loaded into the same web view; a ready one is navigated to the video.
    func userOpened() {
        switch state {
        case .idle:
            stop()
            state = .cancelled("user-open")
            log("prewarm cancelled (user-open)")
        case .scheduled, .loading:
            cancel("user-open")
            consumed = true
        case .ready:
            consumed = true
        case .released, .failed, .cancelled, .disabled, .skipped:
            break
        }
    }

    /// False if nothing was waiting to start.
    @discardableResult
    func cancelIfScheduled(_ reason: String) -> Bool {
        guard state == .scheduled else { return false }
        cancel(reason)
        return true
    }

    /// The page's router is usable.
    func finish() {
        guard state == .loading else { return }
        state = .ready
        consumed = false
        stop()
        log("prewarm ready in \(elapsed)ms")
    }

    func navigationFailed(_ error: Error) {
        guard state == .loading else {
            log("ignored stale prewarm navigation failure", level: "debug")
            return
        }
        log("prewarm navigation failed: \(error.localizedDescription)", level: "warn")
        fail("navigation-failed")
    }

    /// The watch web view is going away. True if it held a prewarmed page no video had used.
    func release() -> Bool {
        stop()
        navigation = nil
        guard state == .loading || state == .ready else { return false }
        state = .released
        return !consumed
    }

    private var isAppActive: Bool { UIApplication.shared.applicationState == .active }
    private var elapsed: Int { Int(Date().timeIntervalSince(startedAt) * 1000) }

    private func networkChanged(_ network: PrewarmPolicy.Network) {
        switch state {
        case .idle:
            if let reason = PrewarmPolicy.skipReason(override: override, isActive: isAppActive, network: network) {
                skip(reason)
            } else {
                schedule(network)
            }
        case .scheduled:
            // `start` checks whether the app is still in front.
            if let reason = PrewarmPolicy.skipReason(override: override, isActive: true, network: network) {
                skip(reason)
            }
        case .loading:
            if !network.satisfied { fail("offline") }
        default:
            stop()
        }
    }

    private func schedule(_ network: PrewarmPolicy.Network) {
        state = .scheduled
        log("prewarm scheduled (delay=\(String(format: "%.1f", Self.delay))s, network=\(network.kind), " +
            "constrained=\(network.constrained ? 1 : 0))")
        setTimer(Self.delay) { $0.start() }
    }

    private func start() {
        guard state == .scheduled else { return }
        guard isAppActive else {
            cancel("background")
            return
        }
        consumed = false
        startedAt = Date()
        state = .loading
        log("prewarm start (home shell)")
        navigation = loadShell?()
        setTimer(Self.timeout) {
            guard $0.state == .loading else { return }
            $0.log("prewarm timeout in \($0.elapsed)ms", level: "warn")
            $0.fail("timeout")
        }
    }

    private func setTimer(_ delay: TimeInterval, _ action: @escaping @MainActor (WatchPrewarm) -> Void) {
        timer?.cancel()
        timer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            action(self)
        }
    }

    private func cancel(_ reason: String) {
        stop()
        state = .cancelled(reason)
        log("prewarm cancelled (\(reason))")
    }

    private func skip(_ reason: String) {
        stop()
        state = reason == "disabled" ? .disabled : .skipped(reason)
        log("prewarm skipped (\(reason))")
    }

    private func fail(_ reason: String) {
        stop()
        navigation = nil
        discardShell?()
        state = .failed
        log("prewarm failed (\(reason))", level: "warn")
    }

    private func stop() {
        timer?.cancel()
        timer = nil
        monitor?.cancel()
        monitor = nil
    }

    private func log(_ message: String, level: String = "info") {
        diagnostics.appendLog(script: "watch", level: level, message: message)
    }
}

private extension PrewarmPolicy.Network {
    init(_ path: NWPath) {
        let kind: String
        if path.usesInterfaceType(.cellular) {
            kind = "cellular"
        } else if path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet) {
            kind = "wifi"
        } else {
            kind = "other"
        }
        self.init(satisfied: path.status == .satisfied, constrained: path.isConstrained, kind: kind)
    }
}
