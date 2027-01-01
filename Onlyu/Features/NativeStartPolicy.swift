import Foundation

/// Every rule about when the native player starts by itself. No UIKit or WebKit, so
/// `scripts/tests/queue` runs it on the Mac.
struct NativeStartPolicy {
    static let settingKey = "onlyu.native.always"

    /// The video already requested for, so one open makes one automatic request. It also keeps
    /// a choice of the web player to that one video.
    private(set) var attempted: String?

    /// The user opened a video, so it may be asked for again.
    mutating func opened() { attempted = nil }

    /// True once per video, when a request should be made now.
    mutating func claim(_ videoId: String, enabled: Bool) -> Bool {
        guard enabled, attempted != videoId else { return false }
        attempted = videoId
        return true
    }

    /// Whether the next video replaces the stream in the running player instead of closing it.
    func swapsInPlace(nativeActive: Bool, keepsView: Bool, enabled: Bool) -> Bool {
        nativeActive && keepsView && enabled
    }
}

/// Where a video begins. YouTube's page knows a remembered position, but may take seconds to say so,
/// so it is only waited for when the feed showed that there is one.
struct NativeStartPosition {
    /// `t=` in the link.
    var link: Double?
    /// The feed showed the red bar of a partly watched video.
    var hasProgress = false

    /// How long a stream that is ready waits for the page's position.
    var pageWait: TimeInterval { link == nil && hasProgress ? 1.5 : 0 }

    func begin(page: Double?) -> Double { link ?? page ?? 0 }

    /// Where to go when the page answers only after the video began. Nil: stay.
    func correction(page: Double?, at position: Double, hasSought: Bool) -> Double? {
        guard link == nil, !hasSought, let page, position < (hasProgress ? 15 : 5),
              page - position > 5 else { return nil }
        return page
    }
}

/// How long a start may take before the web player gets the video.
enum NativeStartLimit {
    /// For YouTube's answer. Below the queue's 15 s skip.
    static let answer: TimeInterval = 14

    /// For the stream, once YouTube has answered. A next video may be off screen, where the web
    /// player can't take over.
    static func stream(isNext: Bool) -> TimeInterval { isNext ? answer : 6 }

    /// YouTube's stream server can sit on a request for a part that nobody asked for lately, and
    /// answer the same one quickly seconds later. So a late stream is opened a second time, from
    /// the address already given, and whichever is ready first plays.
    static func wantsSecondTry(after seconds: TimeInterval, tries: Int) -> Bool { tries == 1 && seconds >= 2.5 }

    /// For the page's data, from when it is asked for.
    static let pageData: TimeInterval = 8
}

/// When what the page's own player loads stands in for YouTube's stream (docs/ARCHITECTURE.md).
enum NativeStandIn {
    /// `after`: seconds since YouTube answered. Off screen the page may sleep.
    static func isWanted(after seconds: TimeInterval, streamIsLost: Bool, isAway: Bool, isSupported: Bool) -> Bool {
        isSupported && !isAway && (streamIsLost || seconds >= 2.5)
    }

    /// It has one quality, so nothing adapts it to a weak connection.
    static func height(isGenerous: Bool) -> Int { isGenerous ? 1080 : 720 }

    /// When to move to YouTube's stream, which also plays on with the phone locked. Nothing is lost
    /// while it can't.
    struct Return {
        private var next: Date
        private var failures = 0

        init(since: Date = Date()) { next = since.addingTimeInterval(8) }

        /// `filled`: seconds on disk, to play under the move.
        func isDue(at now: Date = Date(), filled: Double) -> Bool { now >= next && filled >= 15 }

        mutating func failed(at now: Date = Date()) {
            failures += 1
            next = now.addingTimeInterval(failures == 1 ? 30 : 60)
        }
    }
}
