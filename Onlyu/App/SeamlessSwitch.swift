import AVFoundation

/// Moves playback from one stream to another without a break in the sound.
///
/// Replacing the item inside a player is silent until the new one has loaded. Here a second player
/// loads it at volume 0, starts in step with the first, and only then do the volumes cross. The first
/// player is left running, at volume 0, for the caller to stop once it has taken the new one.
/// Mac check: `scripts/tests/switch/run.sh`.
@MainActor
enum SeamlessSwitch {
    enum Failure: Error {
        case notReady(String)
        /// Paused, seeked or at another speed since: worth another try.
        case disturbed
        case outOfStep
    }

    struct Result {
        let player: AVPlayer
        /// New minus old, in milliseconds, just before the volumes crossed.
        let offset: Double
        let seconds: Double
    }

    /// The largest offset that is let through.
    private static let tolerance = 0.04

    /// `reveal` is called with the new player once it runs in step, and returns when its picture can be
    /// shown. On a throw, or when the task is cancelled, the old player plays on as before.
    static func run(from old: AVPlayer, to item: AVPlayerItem, limit: Double = 12,
                    prepare: (AVPlayer) -> Void = { _ in },
                    reveal: () async -> Void = {}) async throws -> Result {
        let began = Date()
        let rate = old.rate
        guard rate > 0 else { throw Failure.disturbed }
        let new = AVPlayer(playerItem: item)
        new.volume = 0
        new.automaticallyWaitsToMinimizeStalling = false
        new.actionAtItemEnd = old.actionAtItemEnd
        new.defaultRate = old.defaultRate
        #if os(iOS)
        new.audiovisualBackgroundPlaybackPolicy = old.audiovisualBackgroundPlaybackPolicy
        #endif
        prepare(new)
        do {
            while item.status == .unknown {
                try check(old, rate)
                guard Date().timeIntervalSince(began) < limit else { throw Failure.notReady("no answer") }
                try await Task.sleep(for: .milliseconds(30))
            }
            guard item.status == .readyToPlay else {
                throw Failure.notReady((item.error as NSError?).map { "\($0.domain)#\($0.code)" } ?? "unknown")
            }

            // Each miss leaves more time to load before the meeting point.
            var lead = 1.5
            while true {
                guard Date().timeIntervalSince(began) < limit else { throw Failure.notReady("too slow") }
                let target = time(of: old) + lead * Double(rate)
                try await load(new, item, at: target, rate: rate, old: old, until: began.addingTimeInterval(limit))
                let left = (target - time(of: old)) / Double(rate)
                if left > 0.05 {
                    start(new, at: target, rate: rate, after: left)
                    try await Task.sleep(for: .seconds(left + 0.25))
                    break
                }
                lead = min(8, lead - left + 1)
            }

            for attempt in 0... {
                try check(old, rate)
                let offset = time(of: new) - time(of: old)
                if abs(offset) <= tolerance, new.rate > 0 { break }
                // This far apart, one of them was moved.
                guard abs(offset) < 3 else { throw Failure.disturbed }
                guard attempt < 2 else { throw Failure.outOfStep }
                start(new, at: time(of: old) + 0.1 * Double(rate), rate: rate, after: 0.1)
                try await Task.sleep(for: .milliseconds(400))
            }
            await reveal()
            try check(old, rate)
            let offset = time(of: new) - time(of: old)
            guard abs(offset) <= tolerance, new.rate > 0 else { throw Failure.disturbed }
            // With an audio mix (VoiceBoost) a volume is heard about 0.3 s after it is set, and not equally
            // late in both players. A slow crossing hides the difference.
            let isMixed = old.currentItem?.audioMix != nil || item.audioMix != nil
            for step in 1...10 {
                new.volume = Float(step) / 10
                old.volume = 1 - Float(step) / 10
                try await Task.sleep(for: .milliseconds(isMixed ? 40 : 10))
            }
            if isMixed { try await Task.sleep(for: .milliseconds(500)) }
            try check(old, rate)
            new.automaticallyWaitsToMinimizeStalling = true
            return Result(player: new, offset: offset * 1_000, seconds: Date().timeIntervalSince(began))
        } catch {
            old.volume = 1
            new.pause()
            new.replaceCurrentItem(with: nil)
            throw error
        }
    }

    private static func check(_ old: AVPlayer, _ rate: Float) throws {
        try Task.checkCancellation()
        guard old.rate == rate else { throw Failure.disturbed }
    }

    /// Seeks there and waits until enough is loaded to run on from it.
    private static func load(_ new: AVPlayer, _ item: AVPlayerItem, at target: Double, rate: Float,
                             old: AVPlayer, until deadline: Date) async throws {
        let time = CMTime(seconds: target, preferredTimescale: 48_000)
        await new.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero)
        let length = item.duration.seconds
        let wanted = min(target + 3 * Double(rate), length.isFinite ? length - 0.2 : .infinity)
        while !item.loadedTimeRanges.contains(where: {
            $0.timeRangeValue.start.seconds <= target + 0.1 && $0.timeRangeValue.end.seconds >= wanted
        }) {
            try check(old, rate)
            guard item.status != .failed else { throw Failure.notReady("failed while loading") }
            guard Date() < deadline else { throw Failure.notReady("too little loaded") }
            try await Task.sleep(for: .milliseconds(30))
        }
        try check(old, rate)
        _ = await new.preroll(atRate: rate)
        try check(old, rate)
    }

    private static func start(_ player: AVPlayer, at time: Double, rate: Float, after delay: Double) {
        let host = CMTimeAdd(CMClockGetTime(CMClockGetHostTimeClock()), CMTime(seconds: delay, preferredTimescale: 1_000_000))
        player.setRate(rate, time: CMTime(seconds: time, preferredTimescale: 48_000), atHostTime: host)
    }

    static func time(of player: AVPlayer) -> Double {
        let seconds = player.currentItem?.timebase.map { CMTimebaseGetTime($0).seconds } ?? player.currentTime().seconds
        return seconds.isFinite ? seconds : 0
    }
}
