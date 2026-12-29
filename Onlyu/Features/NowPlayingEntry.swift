import Foundation

/// What the lock screen shows.
struct NowPlayingEntry: Equatable {
    var videoId: String
    var title: String
    var artist: String
    var duration: Double
    var elapsed: Double
    /// 0 while paused.
    var rate: Double
    var defaultRate: Double
}

/// Whether the lock screen has to be told again. iOS moves the position on by itself, so telling it
/// every second only costs power. No UIKit, so `scripts/tests/queue` runs it on the Mac.
struct NowPlayingWrites {
    /// How far the position may be from where iOS has it, in seconds.
    static let tolerance = 1.0

    private var last: (entry: NowPlayingEntry, at: Date)?

    /// `interval` is the longest time between two writes: WebKit can replace ours unnoticed.
    func isDue(_ entry: NowPlayingEntry, interval: TimeInterval, at now: Date = Date()) -> Bool {
        guard let last else { return true }
        let passed = now.timeIntervalSince(last.at)
        guard passed >= 0, passed < interval else { return true }
        var expected = last.entry
        expected.elapsed = entry.elapsed
        guard expected == entry else { return true }
        return abs(last.entry.elapsed + passed * last.entry.rate - entry.elapsed) > Self.tolerance
    }

    mutating func wrote(_ entry: NowPlayingEntry, at now: Date = Date()) { last = (entry, now) }
    mutating func forget() { last = nil }
}
