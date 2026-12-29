import Foundation

/// How much picture is worth its power: less while nobody sees it, while it is small, and while the phone
/// is hot or saving power. No UIKit, so `scripts/tests/queue` runs it on the Mac.
struct PlaybackPowerPolicy {
    enum Place { case shown, card, pip, hidden }

    enum Block: Equatable {
        case card, pip, lowPower, heat
        /// Follows "2160p isn't available with".
        var text: String {
            switch self {
            case .card: return "the small player"
            case .pip: return "Picture in Picture"
            case .lowPower: return "Low Power Mode"
            case .heat: return "a hot phone"
            }
        }
    }

    /// Seconds. A glance at another app, or a short lock, stays sharp.
    static let hiddenDelay = 30.0
    static let smallDelay = 15.0
    /// How long the phone has to be cooler before heat no longer counts.
    static let coolDelay = 60.0
    static let hiddenHeight = 480
    static let cardHeight = 720

    private var place = Place.shown
    private var since = Date.distantPast
    private var hotAt: Date?

    /// The most the normal stream may load. Nil is no limit.
    private(set) var height: Int?
    /// Why 1440p/2160p may not play. Off screen it plays on from what is on disk, so nothing blocks it.
    private(set) var block: Block?

    /// About once a second while it plays, and on every change of place. True when the answer changed.
    /// `isPicked`: the quality was picked by hand for this video, which outranks heat and Low Power Mode.
    mutating func update(place: Place, isLowPower: Bool, isHot: Bool, isPicked: Bool, at now: Date = Date()) -> Bool {
        if place != self.place {
            self.place = place
            since = now
        }
        if isHot { hotAt = now }
        if let hotAt, now.timeIntervalSince(hotAt) >= Self.coolDelay { self.hotAt = nil }
        let time = now.timeIntervalSince(since)
        let was = (height, block)

        switch place {
        case .hidden: height = time >= Self.hiddenDelay ? Self.hiddenHeight : nil
        case .card: height = time >= Self.smallDelay ? Self.cardHeight : nil
        case .shown, .pip: height = nil
        }
        if place == .hidden {
            block = nil
        } else if place == .card, time >= Self.smallDelay {
            block = .card
        } else if place == .pip, time >= Self.smallDelay {
            block = .pip
        } else if !isPicked, hotAt != nil {
            block = .heat
        } else if !isPicked, isLowPower {
            block = .lowPower
        } else {
            block = nil
        }
        return was != (height, block)
    }
}

/// The part of a video that was loaded under a limit, and is still soft once the limit is gone.
struct SoftStretch {
    enum Step { case wait, refresh, forget }

    /// Less than this is not worth loading again.
    static let worthIt = 5.0
    /// Loading it again takes a few seconds, so it begins this long before the soft part.
    static let lead = 10.0

    private(set) var from: Double
    private(set) var end = Double.infinity

    /// `position` is where the first soft picture will be: the end of what is loaded.
    init(from position: Double) { from = position }

    /// The limit applies again before the soft part was played.
    mutating func limited() { end = .infinity }
    mutating func lifted(loadedTo position: Double) { end = min(end, position) }
    /// A seek under a limit loads from there.
    mutating func seeked(to position: Double) { from = min(from, position) }

    func step(at position: Double) -> Step {
        if end - max(from, position) < Self.worthIt { return .forget }
        return position >= from - Self.lead ? .refresh : .wait
    }
}
