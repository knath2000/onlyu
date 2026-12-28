import Foundation

/// Every time the native player had to wait, kept across launches, so buffering can be traced to one
/// of its two streams and to the network or the player. No video IDs, titles or addresses. No UIKit, so
/// `scripts/tests/queue` runs it on the Mac.
@MainActor
final class PlaybackStallLog {
    /// Only `stall` is buffering in the middle of playback.
    enum Kind: String, Codable, CaseIterable { case stall, start, seek }

    struct Entry: Codable, Equatable {
        var date: Date
        var kind: Kind
        /// The 1440p/2160p stream made from the page's data, or YouTube's own up to 1080p.
        var isHighRes: Bool
        /// The picked height, 0 for Auto, and the one that played.
        var picked: Int
        var height: Int
        var speed: Double
        var network: String
        var lowData: Bool
        var isAway: Bool
        /// AVPlayer's own reason, shortened.
        var reason: String
        /// Seconds loaded in the player, and for 1440p/2160p on disk, when it began.
        var ahead: Double
        var disk: Double?
        /// Bits per second: what the network gave, and what the quality needs.
        var observed: Double?
        var indicated: Double?
        var duration: Double
        /// The video was paused or closed before it went on.
        var gaveUp: Bool

        var line: String {
            func mbps(_ value: Double?) -> String { value.map { String(format: "%.1f", $0 / 1_000_000) } ?? "-" }
            return "\(kind.rawValue) \(String(format: "%.1f", duration))s\(gaveUp ? " (gave up)" : "") " +
                "stream=\(isHighRes ? "page" : "hls") picked=\(picked == 0 ? "auto" : String(picked)) height=\(height) " +
                "speed=\(speed) net=\(network) lowData=\(lowData ? 1 : 0) away=\(isAway ? 1 : 0) reason=\(reason) " +
                "ahead=\(String(format: "%.1f", ahead))s disk=\(disk.map { String(format: "%.0fs", $0) } ?? "-") " +
                "observed=\(mbps(observed)) needed=\(mbps(indicated)) Mbps"
        }

        /// Too short to notice, or a normal wait at the start or after a seek.
        var isWorthKeeping: Bool { duration >= (kind == .stall ? 0.3 : 2) }
    }

    static let capacity = 100
    private static let listed = 30

    private(set) var entries: [Entry] = []
    private let fileURL: URL

    nonisolated static var defaultURL: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("playback-stalls.json")
    }

    init(fileURL: URL = PlaybackStallLog.defaultURL) {
        self.fileURL = fileURL
        if let data = try? Data(contentsOf: fileURL),
           let saved = try? JSONDecoder().decode([Entry].self, from: data) {
            entries = Array(saved.suffix(Self.capacity))
        }
    }

    func add(_ entry: Entry) {
        guard entry.isWorthKeeping else { return }
        entries.append(entry)
        if entries.count > Self.capacity { entries.removeFirst(entries.count - Self.capacity) }
        guard let data = try? JSONEncoder().encode(entries) else { return }
        try? FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(),
                                                 withIntermediateDirectories: true)
        try? data.write(to: fileURL, options: .atomic)
    }

    func summary() -> String {
        guard !entries.isEmpty else { return "No waits recorded." }
        let time = DateFormatter()
        time.locale = Locale(identifier: "en_US_POSIX")
        time.dateFormat = "MM-dd HH:mm:ss"

        var lines = ["Kept: \(entries.count) of \(Self.capacity). Only \"stall\" is buffering during playback."]
        let groups = Dictionary(grouping: entries) { "\($0.isHighRes ? "page (1440p/2160p)" : "hls (up to 1080p)") \($0.network)" }
        for key in groups.keys.sorted() {
            let group = groups[key] ?? []
            let kinds = Kind.allCases.compactMap { kind -> String? in
                let own = group.filter { $0.kind == kind }
                guard !own.isEmpty else { return nil }
                return "\(kind.rawValue)=\(own.count) (\(Int(own.reduce(0) { $0 + $1.duration }.rounded()))s)"
            }
            lines.append("  \(key): \(kinds.joined(separator: " "))")
        }
        lines.append("Latest (oldest first):")
        lines += entries.suffix(Self.listed).map { "  \(time.string(from: $0.date)) \($0.line)" }
        return lines.joined(separator: "\n")
    }
}
