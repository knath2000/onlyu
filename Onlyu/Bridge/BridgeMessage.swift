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
    /// `title`/`thumbnailURL` are optional display metadata for the native loading cover.
    case openWatch(videoId: String, href: String?, title: String?, thumbnailURL: String?, hasProgress: Bool)
    /// Long-lived watch document reported that YouTube's SPA router is ready (`watch-lifecycle.js`).
    case watchShell(state: String, reason: String?, href: String?)
    /// Readiness stage for a native watch request (`watch-lifecycle.js`).
    case watchStage(token: String, videoId: String?, stage: String, elapsedMs: Int?)
    /// The watch document's current /watch video id changed (SPA or initial route).
    case watchRoute(videoId: String?, href: String?)
    /// Watch web view back control → native dismisses the watch web view.
    case watchExit
    /// Browse pivot-bar selection + avatar URL reported by `tab-bar.js`.
    case tabState(active: String?, avatarURL: String?)
    /// YouTube's header on the browse page slid in or away, or changed mode, e.g. "searching" or
    /// "shorts" (`top-bar.js`).
    case topBar(visible: Bool, mode: String)
    /// A page (watch logo/home link) asked native to switch to a tab, e.g. `home`.
    case tabSelect(tab: String)
    /// Native AVPlayer audio-handoff spike (`native-audio.js`): URL candidate + playback sync.
    case nativeAudio(NativeAudioMessage)
    /// Phase 0 native AVPlayer video spike (`native-video.js`): player rect + overlay state.
    case nativeVideo(NativeVideoMessage)
    /// The optional native player (`native-player.js`): the button was tapped, or the player moved.
    case nativePlayer(NativePlayerMessage)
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
            self = QueueCommand(dictionary: dictionary).map(BridgeMessage.queue) ?? .unknown(type: type)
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
                href: dictionary["href"] as? String,
                title: dictionary["title"] as? String,
                thumbnailURL: dictionary["thumbnailURL"] as? String,
                hasProgress: dictionary["hasProgress"] as? Bool ?? false
            )
        case "watchShell":
            self = .watchShell(
                state: dictionary["state"] as? String ?? "",
                reason: dictionary["reason"] as? String,
                href: dictionary["href"] as? String
            )
        case "watchStage":
            self = .watchStage(
                token: dictionary["token"] as? String ?? "",
                videoId: dictionary["videoId"] as? String,
                stage: dictionary["stage"] as? String ?? "",
                elapsedMs: (dictionary["elapsedMs"] as? NSNumber)?.intValue
            )
        case "watchRoute":
            self = .watchRoute(
                videoId: dictionary["videoId"] as? String,
                href: dictionary["href"] as? String
            )
        case "watchExit":
            self = .watchExit
        case "tabState":
            self = .tabState(
                active: dictionary["active"] as? String,
                avatarURL: dictionary["avatarURL"] as? String
            )
        case "topBar":
            self = .topBar(visible: dictionary["visible"] as? Bool ?? true,
                           mode: dictionary["mode"] as? String ?? "")
        case "tabSelect":
            self = .tabSelect(tab: dictionary["tab"] as? String ?? "")
        case "nativeAudio":
            self = .nativeAudio(NativeAudioMessage(dictionary: dictionary))
        case "nativeVideo":
            self = .nativeVideo(NativeVideoMessage(dictionary: dictionary))
        case "nativePlayer":
            self = .nativePlayer(NativePlayerMessage(dictionary: dictionary))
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
    var channel: String?
    var currentTime: Double?
    var duration: Double?
    var rate: Double?

    init(dictionary: [String: Any]) {
        event = dictionary["event"] as? String ?? "unknown"
        videoId = dictionary["videoId"] as? String
        title = dictionary["title"] as? String
        channel = dictionary["channel"] as? String
        currentTime = (dictionary["currentTime"] as? NSNumber)?.doubleValue
        duration = (dictionary["duration"] as? NSNumber)?.doubleValue
        rate = (dictionary["rate"] as? NSNumber)?.doubleValue
    }
}

extension String {
    /// YouTube video ids are 11 characters of `[A-Za-z0-9_-]`; accept a slightly wider range
    /// so future formats do not break, but never interpolate anything else into JS.
    var isYouTubeVideoID: Bool {
        (6...20).contains(count) && unicodeScalars.allSatisfy { scalar in
            switch scalar {
            case "A"..."Z", "a"..."z", "0"..."9", "_", "-": return true
            default: return false
            }
        }
    }
}

/// Video metadata reported by `queue-bridge.js` for a three-dot menu action.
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
        guard let dictionary, let id = dictionary["videoId"] as? String, id.isYouTubeVideoID else { return nil }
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

    init?(dictionary: [String: Any]) {
        guard let action = Action(rawValue: dictionary["action"] as? String ?? ""),
              let video = QueueVideoInfo(dictionary: dictionary["video"] as? [String: Any]) else { return nil }
        self.action = action
        self.video = video
    }
}

/// Messages from `native-audio.js` (feasibility spike) to `NativeAudioHandoff`.
struct NativeAudioMessage: Equatable {
    var action: String
    var videoId: String?
    var url: String?
    var mimeType: String?
    var itag: Int?
    var bitrate: Int?
    var duration: Double?
    var title: String?
    var channel: String?
    var userAgent: String?
    var hasN: Bool?
    var time: Double?
    var playing: Bool?
    var rate: Double?
    var ended: Bool?

    init(dictionary: [String: Any]) {
        action = dictionary["action"] as? String ?? ""
        videoId = dictionary["videoId"] as? String
        url = dictionary["url"] as? String
        mimeType = dictionary["mimeType"] as? String
        itag = (dictionary["itag"] as? NSNumber)?.intValue
        bitrate = (dictionary["bitrate"] as? NSNumber)?.intValue
        duration = (dictionary["duration"] as? NSNumber)?.doubleValue
        title = dictionary["title"] as? String
        channel = dictionary["channel"] as? String
        userAgent = dictionary["userAgent"] as? String
        if let number = dictionary["hasN"] as? NSNumber { hasN = number.boolValue }
        else if let flag = dictionary["hasN"] as? Bool { hasN = flag }
        else { hasN = nil }
        time = (dictionary["time"] as? NSNumber)?.doubleValue
        if let number = dictionary["playing"] as? NSNumber { playing = number.boolValue }
        else if let flag = dictionary["playing"] as? Bool { playing = flag }
        else { playing = nil }
        rate = (dictionary["rate"] as? NSNumber)?.doubleValue
        if let number = dictionary["ended"] as? NSNumber { ended = number.boolValue }
        else if let flag = dictionary["ended"] as? Bool { ended = flag }
        else { ended = nil }
    }
}

/// Messages from `native-video.js` (Phase 0 hybrid native video spike).
struct NativeVideoMessage: Equatable {
    var action: String
    var videoId: String?
    var found: Bool?
    var x: Double?
    var y: Double?
    var width: Double?
    var height: Double?
    var viewportWidth: Double?
    var viewportHeight: Double?
    var dpr: Double?
    // Phase 0.2 page-side media fetch probe result (`action: "urlProbe"`).
    var probeId: String?
    var url: String?
    var ok: Bool?
    var http: Int?
    var statusText: String?
    var contentType: String?
    var contentRange: String?
    var bytes: Int?
    var error: String?

    init(dictionary: [String: Any]) {
        action = dictionary["action"] as? String ?? ""
        videoId = dictionary["videoId"] as? String
        if let number = dictionary["found"] as? NSNumber { found = number.boolValue }
        else if let flag = dictionary["found"] as? Bool { found = flag }
        else { found = nil }
        x = (dictionary["x"] as? NSNumber)?.doubleValue
        y = (dictionary["y"] as? NSNumber)?.doubleValue
        width = (dictionary["width"] as? NSNumber)?.doubleValue
        height = (dictionary["height"] as? NSNumber)?.doubleValue
        viewportWidth = (dictionary["viewportWidth"] as? NSNumber)?.doubleValue
        viewportHeight = (dictionary["viewportHeight"] as? NSNumber)?.doubleValue
        dpr = (dictionary["dpr"] as? NSNumber)?.doubleValue
        probeId = dictionary["probeId"] as? String
        url = dictionary["url"] as? String
        if let number = dictionary["ok"] as? NSNumber { ok = number.boolValue }
        else if let flag = dictionary["ok"] as? Bool { ok = flag }
        else { ok = nil }
        http = (dictionary["http"] as? NSNumber)?.intValue
        statusText = dictionary["statusText"] as? String
        contentType = dictionary["contentType"] as? String
        contentRange = dictionary["contentRange"] as? String
        bytes = (dictionary["bytes"] as? NSNumber)?.intValue
        error = dictionary["error"] as? String
    }
}

/// Messages from `native-player.js` to `NativePlayer`. The rect is in the page's document
/// coordinates, in CSS pixels.
struct NativePlayerMessage: Equatable {
    var action: String
    var videoId: String?
    var title: String?
    var channel: String?
    var hl: String?
    var gl: String?
    var time: Double?
    var x: Double?
    var y: Double?
    var width: Double?
    var height: Double?
    var viewportWidth: Double?
    // While the page draws the picture (`action: "page"`).
    var playing: Bool?
    var waiting: Bool?
    var ended: Bool?
    var live: Bool?
    /// Only YouTube's own buttons can answer what is on the picture.
    var needs: Bool?
    var picture: Bool?
    var pip: Bool?
    var duration: Double?
    var buffered: Double?
    var rate: Double?
    /// What YouTube's own autoplay would have played, once the video ended.
    var next: String?

    init(dictionary: [String: Any]) {
        func number(_ key: String) -> Double? { (dictionary[key] as? NSNumber)?.doubleValue }
        action = dictionary["action"] as? String ?? ""
        videoId = dictionary["videoId"] as? String
        title = dictionary["title"] as? String
        channel = dictionary["channel"] as? String
        hl = dictionary["hl"] as? String
        gl = dictionary["gl"] as? String
        time = number("time")
        x = number("x")
        y = number("y")
        width = number("width")
        height = number("height")
        viewportWidth = number("viewportWidth")
        playing = dictionary["playing"] as? Bool
        waiting = dictionary["waiting"] as? Bool
        ended = dictionary["ended"] as? Bool
        live = dictionary["live"] as? Bool
        needs = dictionary["needs"] as? Bool
        picture = dictionary["picture"] as? Bool
        pip = dictionary["pip"] as? Bool
        next = dictionary["next"] as? String
        duration = number("duration")
        buffered = number("buffered")
        rate = number("rate")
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
