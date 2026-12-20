import Foundation

/// Typed page → native bridge payloads. Spec: docs/ARCHITECTURE.md §5.
///
/// Every message arrives on the `onlyu` script-message channel as a dictionary with a
/// `type` string. Unknown types decode to `.unknown` so newer scripts never crash an
/// older shell.
enum BridgeMessage: Equatable {
    case scriptInstalled(script: String, version: String)
    case log(script: String, level: String, message: String)
    case navigation(url: String)
    case player(PlayerEvent)
    case queue(QueueCommand)
    case stats(ScriptStats)
    /// In-page miniplayer card opened/closed (`miniplayer.js`); `action` is "expand" or "close".
    case miniplayer(state: String, action: String?)
    /// Browse tap on a /watch link (`watch-router.js`) → native opens the watch web view.
    case openWatch(videoId: String, href: String?)
    /// Watch web view back control → native dismisses the watch web view.
    case watchExit
    case unknown(type: String)

    init?(body: Any) {
        guard let dictionary = body as? [String: Any],
              let type = dictionary["type"] as? String else { return nil }
        self.init(type: type, dictionary: dictionary)
    }

    init(type: String, dictionary: [String: Any]) {
        switch type {
        case "scriptInstalled":
            self = .scriptInstalled(
                script: dictionary["script"] as? String ?? "unknown",
                version: dictionary["version"] as? String ?? "?"
            )
        case "log":
            self = .log(
                script: dictionary["script"] as? String ?? "unknown",
                level: dictionary["level"] as? String ?? "info",
                message: dictionary["message"] as? String ?? ""
            )
        case "navigation":
            self = .navigation(url: dictionary["url"] as? String ?? "")
        case "player":
            self = .player(PlayerEvent(dictionary: dictionary))
        case "queue":
            self = .queue(QueueCommand(dictionary: dictionary))
        case "stats":
            self = .stats(ScriptStats(dictionary: dictionary))
        case "miniplayer":
            self = .miniplayer(
                state: dictionary["state"] as? String ?? "unknown",
                action: dictionary["action"] as? String
            )
        case "openWatch":
            self = .openWatch(
                videoId: dictionary["videoId"] as? String ?? "",
                href: dictionary["href"] as? String
            )
        case "watchExit":
            self = .watchExit
        default:
            self = .unknown(type: type)
        }
    }
}

/// A playback event reported by `queue-bridge.js` (Phase 5) or similar.
struct PlayerEvent: Equatable {
    var event: String
    var videoId: String?
    var title: String?
    var currentTime: Double?
    var duration: Double?
    var rate: Double?

    init(dictionary: [String: Any]) {
        event = dictionary["event"] as? String ?? "unknown"
        videoId = dictionary["videoId"] as? String
        title = dictionary["title"] as? String
        currentTime = (dictionary["currentTime"] as? NSNumber)?.doubleValue
        duration = (dictionary["duration"] as? NSNumber)?.doubleValue
        rate = (dictionary["rate"] as? NSNumber)?.doubleValue
    }
}

/// Video metadata reported by `queue-bridge.js` for a three-dot menu action or the
/// currently playing video.
struct QueueVideoInfo: Equatable {
    var videoId: String
    var title: String?
    var channel: String?
    var duration: Double?
    var thumbnailURL: String?

    init(videoId: String, title: String? = nil, channel: String? = nil, duration: Double? = nil, thumbnailURL: String? = nil) {
        self.videoId = videoId
        self.title = title
        self.channel = channel
        self.duration = duration
        self.thumbnailURL = thumbnailURL
    }

    init?(dictionary: [String: Any]?) {
        guard let dictionary, let id = dictionary["videoId"] as? String, !id.isEmpty else { return nil }
        videoId = id
        title = dictionary["title"] as? String
        channel = dictionary["channel"] as? String
        duration = (dictionary["duration"] as? NSNumber)?.doubleValue
        thumbnailURL = dictionary["thumbnailURL"] as? String
    }
}

/// "Play next in queue" / "Play last in queue" pressed in YouTube's three-dot video menu.
struct QueueCommand: Equatable {
    enum Action: String {
        case addNext
        case addLast
    }

    var action: Action
    var video: QueueVideoInfo
    var nowPlaying: QueueVideoInfo?

    init(dictionary: [String: Any]) {
        action = Action(rawValue: dictionary["action"] as? String ?? "") ?? .addLast
        video = QueueVideoInfo(dictionary: dictionary["video"] as? [String: Any]) ?? QueueVideoInfo(videoId: "")
        nowPlaying = QueueVideoInfo(dictionary: dictionary["nowPlaying"] as? [String: Any])
    }
}

/// Counters reported by `adblock.js` (Phase 2).
struct ScriptStats: Equatable {
    var script: String
    var pruned: Int
    var blocked: Int
    var dismissed: Int
    var ssai: Bool

    init(dictionary: [String: Any]) {
        script = dictionary["script"] as? String ?? "unknown"
        pruned = (dictionary["pruned"] as? NSNumber)?.intValue ?? 0
        blocked = (dictionary["blocked"] as? NSNumber)?.intValue ?? 0
        dismissed = (dictionary["dismissed"] as? NSNumber)?.intValue ?? 0
        if let flag = dictionary["ssai"] as? NSNumber {
            ssai = flag.boolValue
        } else {
            ssai = dictionary["ssai"] as? Bool ?? false
        }
    }
}
