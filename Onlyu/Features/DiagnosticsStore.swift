import Combine
import Foundation

/// In-memory diagnostics for the hidden diagnostics sheet.
/// Fed by `BrowserController` from typed bridge messages and native web-view callbacks.
@MainActor
final class DiagnosticsStore: ObservableObject {
    struct ScriptState: Equatable {
        var version: String
        var installedAt: Date
        var installCount: Int
    }

    struct LogEntry: Identifiable, Equatable {
        let id = UUID()
        let date: Date
        let script: String
        let level: String
        let message: String
    }

    enum ContentRuleState: Equatable {
        case pending
        case active(ruleCount: Int)
        case failed
    }

    static let expectedScripts = ScriptLoader.modules.map(\.name)
    private static let maxLogs = 300

    @Published private(set) var scripts: [String: ScriptState] = [:]
    @Published private(set) var logs: [LogEntry] = []
    @Published private(set) var stats: [String: ScriptStats] = [:]
    @Published private(set) var lastNavigationURL: String?
    @Published private(set) var currentURL: String?
    @Published private(set) var pageFinishedCount = 0
    @Published private(set) var contentRules: ContentRuleState = .pending
    @Published private(set) var lastBridgeMessageAt: Date?
    @Published private(set) var nativeVideoStatus: String = "idle"
    @Published private(set) var watchPrewarmStatus: String = "idle"

    let startedAt = Date()
    let requestLog = NativeRequestLog()
    let stallLog = PlaybackStallLog()
    let network = NetworkMonitor()
    var onNetworkChange: (() -> Void)?

    init() {
        network.onChange = { [weak self] old, new in
            self?.appendLog(script: "network", level: "info",
                            message: "network changed: \(old.kind) -> \(new.description)")
            self?.onNetworkChange?()
        }
    }

    // MARK: Bridge messages

    func record(_ message: BridgeMessage) {
        lastBridgeMessageAt = Date()
        switch message {
        case let .scriptInstalled(script, version):
            let previous = scripts[script]
            scripts[script] = ScriptState(
                version: version,
                installedAt: Date(),
                installCount: (previous?.installCount ?? 0) + 1
            )
            if previous == nil {
                appendLog(script: script, level: "info", message: "script installed v\(version)")
            }
            Log.log(script: script, level: "info", message: "scriptInstalled v\(version)")

        case let .log(script, level, text):
            appendLog(script: script, level: level, message: text)
            Log.log(script: script, level: level, message: text)

        case let .navigation(url):
            lastNavigationURL = url
            currentURL = url
            Log.log(script: "web", level: "debug", message: "navigation \(url)")

        case let .player(event):
            Log.log(script: "queue", level: "debug", message: "player \(event.event) video=\(event.videoId ?? "-")")

        case let .queue(command):
            Log.log(script: "queue", level: "info", message: "queue \(command.action.rawValue) video=\(command.video.videoId)")

        case let .stats(newStats):
            stats[newStats.script] = newStats
            Log.log(
                script: newStats.script,
                level: "debug",
                message: "stats pruned=\(newStats.pruned) blocked=\(newStats.blocked) dismissed=\(newStats.dismissed) ssai=\(newStats.ssai)"
            )

        case let .miniplayer(state, action):
            let suffix = action.map { " (\($0))" } ?? ""
            appendLog(script: "miniplayer", level: "info", message: "card \(state)\(suffix)")
            Log.log(script: "miniplayer", level: "info", message: "card \(state)\(suffix)")

        case let .openWatch(videoId, _, _, _, _):
            Log.log(script: "watch", level: "debug", message: "openWatch \(videoId)")

        case let .watchShell(state, reason, _):
            Log.log(script: "watch", level: "debug", message: "watch shell \(state) (\(reason ?? "-"))")

        case let .watchStage(token, videoId, stage, _):
            Log.log(script: "watch", level: "debug", message: "watch stage \(stage) video=\(videoId ?? "-") token=\(token.prefix(8))")

        case let .watchRoute(videoId, _):
            Log.log(script: "watch", level: "debug", message: "watch route \(videoId ?? "-")")

        case .watchExit:
            Log.log(script: "watch", level: "debug", message: "watchExit")

        case .topBar:
            break
        case let .tabState(active, avatarURL):
            Log.log(script: "tabs", level: "debug", message: "tabState active=\(active ?? "-") avatar=\(avatarURL == nil ? "-" : "yes")")

        case let .tabSelect(tab):
            Log.log(script: "tabs", level: "debug", message: "tabSelect \(tab)")

        case let .nativePlayer(message):
            Log.log(script: "native-player", level: "debug", message: "\(message.action) video=\(message.videoId ?? "-")")

        case .nativeAudio:
            // Native player logs its own events; sync messages are high-frequency, don't log them.
            break

        case .nativeVideo:
            // Player rect updates are high-frequency; the spike logs its own state transitions.
            break

        case let .unknown(type):
            appendLog(script: "bridge", level: "debug", message: "unknown message type: \(type)")
        }
    }

    // MARK: Native events

    func setContentRules(_ state: ContentRuleState) {
        contentRules = state
        if case .failed = state {
            Log.log(script: "web", level: "error", message: "content rules failed to load")
        } else {
            Log.log(script: "web", level: "info", message: "content rules: \(contentRulesDescription)")
        }
    }

    func notePageFinished(url: String?) {
        pageFinishedCount += 1
        if let url { currentURL = url }
        Log.log(script: "web", level: "debug", message: "page finished: \(url ?? "-")")
    }

    func setNativeVideoStatus(_ status: String) {
        nativeVideoStatus = status
    }

    func setWatchPrewarmStatus(_ status: String) {
        watchPrewarmStatus = status
    }

    func appendLog(script: String, level: String, message: String) {
        logs.append(LogEntry(date: Date(), script: script, level: level, message: message))
        if logs.count > Self.maxLogs {
            logs.removeFirst(logs.count - Self.maxLogs)
        }
    }

    // MARK: Snapshots

    var contentRulesDescription: String {
        switch contentRules {
        case .pending: return "pending"
        case let .active(ruleCount): return "active (\(ruleCount) rules)"
        case .failed: return "not loaded"
        }
    }

    /// Plain-text dump behind the "Copy diagnostics" button.
    func snapshot() -> String {
        var lines: [String] = []
        lines.append("Onlyu diagnostics")
        lines.append("App: \(AppInfo.versionString)")
        lines.append("Now: \(Self.timestampFormatter.string(from: Date())) \(TimeZone.current.identifier)")
        lines.append("Device: \(AppInfo.deviceDescription)")
        lines.append("Network: \(network.state.description)")
        lines.append("Always use native player: \(NativePlayer.alwaysNative ? "on" : "off")")
        lines.append("Session started: \(Self.timestampFormatter.string(from: startedAt))")
        lines.append("Content rules: \(contentRulesDescription)")
        lines.append("Watch prewarm: \(watchPrewarmStatus)")
        lines.append("Native video spike: \(nativeVideoStatus)")
        lines.append("Page loads finished: \(pageFinishedCount)")
        lines.append("Current URL: \(currentURL ?? "-")")
        lines.append("Last navigation event: \(lastNavigationURL ?? "-")")
        lines.append("")
        lines.append("Scripts:")
        for name in Self.expectedScripts {
            if let state = scripts[name] {
                lines.append("  \(name) v\(state.version) (installs: \(state.installCount))")
            } else {
                lines.append("  \(name) NOT INSTALLED")
            }
        }
        for (name, state) in scripts.sorted(by: { $0.key < $1.key }) where !Self.expectedScripts.contains(name) {
            lines.append("  \(name) v\(state.version) (extra, installs: \(state.installCount))")
        }
        if !stats.isEmpty {
            lines.append("")
            lines.append("Stats:")
            for name in stats.keys.sorted() {
                guard let entry = stats[name] else { continue }
                lines.append("  \(name): pruned=\(entry.pruned) blocked=\(entry.blocked) dismissed=\(entry.dismissed) ssai=\(entry.ssai)")
            }
        }
        lines.append("")
        lines.append("Native requests:")
        lines += requestLog.summary().split(separator: "\n").map { "  \($0)" }
        lines.append("")
        lines.append("Native waits:")
        lines += stallLog.summary().split(separator: "\n").map { "  \($0)" }
        lines.append("")
        lines.append("Recent logs:")
        for entry in logs {
            lines.append("  \(Self.timestampFormatter.string(from: entry.date)) [\(entry.script)] \(entry.level): \(entry.message)")
        }
        return lines.joined(separator: "\n")
    }

    private static let timestampFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return formatter
    }()
}
