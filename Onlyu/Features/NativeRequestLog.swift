import CryptoKit
import Foundation

/// What each native stream request looked like from the network's side, kept across launches so
/// a bot block can be compared with what came before it. No video IDs, titles, URLs or full
/// addresses. No UIKit, so `scripts/tests/queue` runs it on the Mac.
@MainActor
final class NativeRequestLog {
    /// `retry` was build 71's Try Again; it stays so saved entries still load.
    enum Trigger: String, Codable { case auto, tap, next, retry }

    enum Outcome: String, Codable, CaseIterable {
        case ok, bot, http403, http429, other, error

        var isBlock: Bool { self == .bot || self == .http403 || self == .http429 }
    }

    struct Entry: Codable, Equatable {
        var date: Date
        var trigger: Trigger
        /// wifi, cellular, wired, other or unknown.
        var network: String
        /// v4, v6 or unknown.
        var ip: String
        /// IPv6 only: hash of the /64 prefix, then of the whole address.
        var tag: String?
        var proto: String?
        var vpn: Bool
        var proxy: Bool
        var reused: Bool
        var result: Outcome
        var http: Int?
        /// YouTube's own status, as the reason may be in another language.
        var status: String?
        var duration: Double

        /// The fields shared by the Diagnostics line and the summary.
        var connection: String {
            "net=\(network) ip=\(ip) tag=\(tag ?? "-") proto=\(proto ?? "-") vpn=\(vpn ? 1 : 0) " +
                "proxy=\(proxy ? 1 : 0) reused=\(reused ? 1 : 0) ms=\(Int((duration * 1000).rounded()))"
        }
    }

    static let capacity = 100
    private static let listed = 30

    private(set) var entries: [Entry] = []
    private let fileURL: URL

    nonisolated static var defaultURL: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("native-requests.json")
    }

    init(fileURL: URL = NativeRequestLog.defaultURL) {
        self.fileURL = fileURL
        if let data = try? Data(contentsOf: fileURL),
           let saved = try? JSONDecoder().decode([Entry].self, from: data) {
            entries = Array(saved.suffix(Self.capacity))
        }
    }

    func add(_ entry: Entry) {
        entries.append(entry)
        if entries.count > Self.capacity { entries.removeFirst(entries.count - Self.capacity) }
        guard let data = try? JSONEncoder().encode(entries) else { return }
        try? FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(),
                                                 withIntermediateDirectories: true)
        try? data.write(to: fileURL, options: .atomic)
    }

    func count(within seconds: TimeInterval, of now: Date = Date()) -> Int {
        entries.filter { now.timeIntervalSince($0.date) <= seconds }.count
    }

    nonisolated static func classify(http: Int, status: String, reason: String) -> Outcome {
        if http == 403 { return .http403 }
        if http == 429 { return .http429 }
        if status == "LOGIN_REQUIRED", reason.range(of: "\\bbot\\b", options: [.regularExpression, .caseInsensitive]) != nil {
            return .bot
        }
        return http == 200 && status == "OK" ? .ok : .other
    }

    /// The family of this device's own address on the connection, and for IPv6 a tag: the /64
    /// prefix says whether it's the same network, the whole address whether it's the same one.
    /// IPv4 gets no tag, since the device only sees its private address.
    nonisolated static func address(_ local: String?) -> (ip: String, tag: String?) {
        guard let text = local?.split(separator: "%").first.map(String.init) else { return ("unknown", nil) }
        var v4 = in_addr()
        if inet_pton(AF_INET, text, &v4) == 1 { return ("v4", nil) }
        var v6 = in6_addr()
        guard inet_pton(AF_INET6, text, &v6) == 1 else { return ("unknown", nil) }
        let bytes = withUnsafeBytes(of: &v6) { Array($0) }
        // An IPv4 address written as IPv6.
        if bytes.prefix(10).allSatisfy({ $0 == 0 }), bytes[10] == 0xff, bytes[11] == 0xff { return ("v4", nil) }
        return ("v6", "\(hash(bytes.prefix(8)))/\(hash(bytes[...]))")
    }

    /// Unsalted, so the phone's and the simulator's tags can be compared.
    private nonisolated static func hash(_ bytes: ArraySlice<UInt8>) -> String {
        SHA256.hash(data: Data(bytes)).prefix(2).map { String(format: "%02x", $0) }.joined()
    }

    func summary(now: Date = Date()) -> String {
        guard !entries.isEmpty else { return "No native requests recorded." }
        let time = DateFormatter()
        time.locale = Locale(identifier: "en_US_POSIX")
        time.dateFormat = "MM-dd HH:mm:ss"

        var lines = ["Kept: \(entries.count) of \(Self.capacity). Last 10 min: \(count(within: 600, of: now)), " +
                     "1 h: \(count(within: 3600, of: now)), 24 h: \(count(within: 86400, of: now))"]
        lines.append("Totals:")
        let groups = Dictionary(grouping: entries) { "\($0.network) \($0.ip)" }
        for key in groups.keys.sorted() {
            let group = groups[key] ?? []
            let results = Outcome.allCases.compactMap { outcome -> String? in
                let number = group.filter { $0.result == outcome }.count
                return number > 0 ? "\(outcome.rawValue)=\(number)" : nil
            }
            lines.append("  \(key): \(group.count) (\(results.joined(separator: " ")))")
        }
        for network in Set(entries.map(\.network)).sorted() {
            let own = entries.filter { $0.network == network }
            let ok = own.last { $0.result == .ok }.map { time.string(from: $0.date) } ?? "-"
            let block = own.last { $0.result.isBlock }.map { time.string(from: $0.date) } ?? "-"
            lines.append("  \(network): last ok \(ok), last block \(block)")
        }
        lines.append("Latest (oldest first):")
        for entry in entries.suffix(Self.listed) {
            lines.append("  \(time.string(from: entry.date)) \(entry.result.rawValue) trigger=\(entry.trigger.rawValue) " +
                         "http=\(entry.http.map(String.init) ?? "-") status=\(entry.status ?? "-") \(entry.connection)")
        }
        return lines.joined(separator: "\n")
    }
}
