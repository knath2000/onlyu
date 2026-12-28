import Foundation

/// When 1440p/2160p gives way to the normal stream because the page can't load it as fast as it plays,
/// and when it may try again. One per video. No UIKit, so `scripts/tests/queue` runs it on the Mac.
///
/// That stream has a single quality, so nothing else keeps it from running dry.
struct HighResFeedPolicy {
    /// Seconds. Below `low` and shrinking, or below `floor` in any case, it is time to go: the hidden
    /// switch needs several seconds of sound to work under.
    static let low = 12.0
    static let floor = 6.0
    /// A seek empties what is ahead, and loading it again is not a failure.
    static let seekGrace = 8.0
    static let cooldown = 30.0
    /// How long the page gets to load enough to begin, while the normal stream needs the network too.
    static let startLimit = 45.0
    /// Data comes in segments of about 5 s, so what is left goes up and down. The lowest points of two
    /// such spans show whether it shrinks.
    private static let span = 5.0

    private var samples: [(at: Date, filled: Double)] = []
    private var stalledAt: Date?
    private var waited = 0.0
    private var waitedAt: Date?
    private var droppedAt: Date?
    private(set) var drops = 0
    /// Nothing above this is tried again for this video.
    private(set) var ceiling: Int?

    /// Seconds to have on disk before it begins. More once it has failed.
    var enough: Double { drops == 0 ? 12 : 25 }
    /// It gave way twice: the normal stream stays.
    var isOver: Bool { drops >= 2 }

    func mayStart(at now: Date = Date()) -> Bool {
        guard !isOver else { return false }
        return droppedAt.map { now.timeIntervalSince($0) >= Self.cooldown } ?? true
    }

    /// Once a second while it plays. The reason to go back to the normal stream, or nil. `filled` is the
    /// seconds on disk from the playhead on, and `sinceSeek` the seconds since the last seek or start.
    mutating func reasonToLeave(filled: Double, reachesEnd: Bool, rate: Double, isPlaying: Bool, isWaiting: Bool,
                                sinceSeek: Double, at now: Date = Date()) -> String? {
        guard isPlaying, !reachesEnd, sinceSeek >= Self.seekGrace else {
            rest()
            return nil
        }
        stalledAt = isWaiting ? stalledAt ?? now : nil
        samples.append((now, filled))
        samples.removeAll { now.timeIntervalSince($0.at) >= Self.span * 2 }
        let speed = max(1, rate)
        if let stalledAt, now.timeIntervalSince(stalledAt) >= 2, filled < Self.low * speed { return "stalled" }
        if filled < Self.floor * speed { return "nearly empty" }
        guard filled < Self.low * speed else { return nil }
        let recent = samples.filter { now.timeIntervalSince($0.at) < Self.span }.map(\.filled)
        let earlier = samples.dropLast(recent.count).map(\.filled)
        guard earlier.count >= 4, let was = earlier.min(), let lowest = recent.min() else { return nil }
        return lowest < was - 2 ? "running low" : nil
    }

    /// Off screen, paused, or somewhere else in the video: what came before says nothing now.
    mutating func rest() {
        samples = []
        stalledAt = nil
    }

    /// Once a second while the page loads and the normal stream plays. True when it takes too long.
    mutating func isTooSlow(filled: Double, reachesEnd: Bool, isPlaying: Bool, at now: Date = Date()) -> Bool {
        defer { waitedAt = now }
        guard isPlaying, !reachesEnd, filled < enough else { return false }
        // A gap is time asleep.
        waited += min(2, waitedAt.map { now.timeIntervalSince($0) } ?? 0)
        return waited > Self.startLimit
    }

    mutating func started() {
        rest()
        waited = 0
        waitedAt = nil
    }

    /// It gave way at `height`. The next try is one step down, if the video has one.
    mutating func dropped(from height: Int, offered: [Int], at now: Date = Date()) {
        drops += 1
        droppedAt = now
        ceiling = offered.filter { $0 < height }.max() ?? height
        started()
    }
}
