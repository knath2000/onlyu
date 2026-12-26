import Foundation

/// What was watched of one video in the native player, for YouTube's history. The page sends it
/// (`native-player.js` `report()`). No UIKit or WebKit, so `scripts/tests/queue` runs it on the Mac.
struct WatchHistory {
    /// Seconds into the video.
    struct Stretch: Equatable {
        var start: Double
        var end: Double
        var rate: Double
    }

    /// Seconds between reports, as YouTube's player spaces them; the last one repeats.
    private static let intervals: [Double] = [10, 10, 10, 40]
    /// A refused report (the page isn't on this video yet) is offered again after this.
    private static let retryInterval: Double = 3
    /// How far the position may run ahead of the clock before it counts as a seek.
    private static let tolerance: Double = 1

    let videoId: String
    /// YouTube's name for one viewing: 16 random characters.
    let playbackId: String
    private(set) var pending: [Stretch] = []
    private var last: (position: Double, rate: Double, playing: Bool, at: Date)?
    private var startedAt: Date?
    private var reports = 0
    private var dueAt: Date?

    init(videoId: String) {
        self.videoId = videoId
        let letters = Array("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_")
        playbackId = String((0..<16).map { _ in letters.randomElement()! })
    }

    /// Call often, and whenever playback starts or stops. Seeks are noticed by themselves.
    mutating func sample(position: Double, rate: Double, playing: Bool, at now: Date = Date()) {
        defer { last = (position, rate, playing, now) }
        if playing, startedAt == nil {
            startedAt = now
            dueAt = now.addingTimeInterval(Self.intervals[0])
        }
        guard let last, last.playing else { return }
        let moved = position - last.position
        let possible = max(0, now.timeIntervalSince(last.at)) * max(rate, last.rate, 1)
        guard moved > 0, moved <= possible + Self.tolerance else { return }
        if let open = pending.last, abs(open.end - last.position) < 0.01, open.rate == last.rate {
            pending[pending.count - 1].end = position
        } else {
            pending.append(Stretch(start: last.position, end: position, rate: last.rate))
        }
    }

    func isDue(at now: Date = Date()) -> Bool {
        guard !pending.isEmpty, let dueAt else { return false }
        return now >= dueAt
    }

    /// Hands over the unsent stretches; `putBack` returns them if the page refuses. The position
    /// reported is where the last one ended, as a failed player may have lost its own.
    mutating func take(at now: Date = Date()) -> (stretches: [Stretch], elapsed: Double)? {
        guard !pending.isEmpty else { return nil }
        let taken = pending
        pending = []
        reports += 1
        dueAt = now.addingTimeInterval(Self.intervals[min(reports, Self.intervals.count - 1)])
        return (taken, startedAt.map { now.timeIntervalSince($0) } ?? 0)
    }

    mutating func putBack(_ stretches: [Stretch], at now: Date = Date()) {
        pending.insert(contentsOf: stretches, at: 0)
        reports = max(0, reports - 1)
        dueAt = now.addingTimeInterval(Self.retryInterval)
    }

    /// The report as a JavaScript object.
    func script(_ stretches: [Stretch], elapsed: Double, state: String, final: Bool) -> String {
        func number(_ value: Double) -> String {
            String(format: "%.3f", locale: Locale(identifier: "en_US_POSIX"), value.isFinite ? value : 0)
        }
        let list = stretches.map { "[\(number($0.start)),\(number($0.end)),\(number($0.rate))]" }
        return "{id:'\(playbackId)',state:'\(state)',final:\(final),elapsed:\(number(elapsed)),"
            + "stretches:[\(list.joined(separator: ","))]}"
    }
}
