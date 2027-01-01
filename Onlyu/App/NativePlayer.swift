import AVFoundation
import SwiftUI
import UIKit
import WebKit

/// The native player: our own controls over an `AVPlayer` on the watch page or its miniplayer
/// card. It starts by itself for each video (`NativeStartPolicy`) or from the button. When it
/// fails, for any reason, the web player takes over and a message says so; the next video tries
/// native again. Page half: `Scripts/native-player.js`.
///
/// One cookie-free request is made per video, another only when the user taps the button, and
/// no other client. The stream address is never logged.
@MainActor
final class NativePlayer: NSObject, RemotePlaybackHandling {
    /// What the web player should do when native mode ends.
    enum Resume {
        /// Carry on where the native player was.
        case current
        /// Start this video again.
        case fromStart
        /// Another video, or no page: leave the web player alone.
        case none
        /// Keep it paused until the web player takes over after a failure.
        case held
    }

    /// Why the web player is taking over.
    fileprivate enum Cause {
        case blocked, live, other

        var message: String {
            switch self {
            case .blocked: return "YouTube blocked the native player. Playing in the web player."
            case .live: return "Live videos play in the web player."
            case .other: return "The native player didn\u{2019}t work. Playing in the web player."
            }
        }
    }

    /// Native playback that didn't work, until the web player has taken over.
    struct Failure {
        let id = UUID()
        let videoId: String
        fileprivate let cause: Cause
        let detail: String
        /// Where to carry on. Nil: wherever YouTube has it.
        var time: Double?
        /// Nil: the web player's own.
        let rate: Float?
        /// Off for a video the user had paused, or a failure off screen.
        var playing: Bool
        /// The page hasn't said where it is yet.
        var awaitsTime: Bool
        /// It happened off screen, where the page's data wasn't to be had: that is tried on return.
        var mayStandIn = false
    }

    /// Where a start picks up a video that native already played.
    private struct Position {
        var time: Double?
        var rate: Float?
        var playing = true
    }

    private struct Source {
        let videoId: String
        var title: String
        var channel: String
    }

    private let webViewProvider: () -> WKWebView?
    private let diagnostics: DiagnosticsStore
    private let nowPlaying: NowPlayingCenter
    private let streamRequest: NativeStreamRequest

    /// The chevron, after native has ended.
    var onMinimise: (() -> Void)?
    var onNext: (() -> Void)?
    var onPrevious: ((Double) -> Void)?
    var onRestoreFromPiP: (() -> Void)?
    /// The queue's next video: "" if it picks only then, nil if there is none.
    var queuedNext: (() -> String?)?
    /// Before native plays or holds the page: the other native and lock screen paths stand down.
    var onActivate: (() -> Void)?
    /// Native playback ended while the app was off screen; the web player takes over. Not
    /// called for a failure, which waits until the app is in front.
    var onBackgroundExit: (() -> Void)?
    var onEnded: ((PlayerEvent) -> Void)?
    var onPlaying: ((PlayerEvent) -> Void)?
    /// An automatic start succeeded or gave up, so the loading cover can go.
    var onStartResolved: (() -> Void)?
    /// The current video's first frame shows, so what stood in for it can go.
    var onPicture: (() -> Void)?
    /// Whether the watch view is the miniplayer card.
    var isCardShown: () -> Bool = { false }
    var onCardExpand: (() -> Void)?
    var onCardClose: (() -> Void)?
    /// Native didn't work: video, time (nil: YouTube's own), speed and whether to play.
    var onUseWeb: ((String, Double?, Float?, Bool) -> Void)?
    /// Native stopped by itself on the card: the page has to make its own.
    var onCardLost: (() -> Void)?

    private(set) var policy = NativeStartPolicy()
    #if ONLYU_NATIVE_VIDEO_SPIKE
    var isOffForTest = false
    /// Like `ONLYU_NATIVE_FAIL`, from Diagnostics, until the app closes.
    static var forcedForTest = ""
    #endif
    private(set) var isActive = false
    private(set) var failure: Failure?
    private var failureTask: Task<Void, Never>?
    var videoId: String? { source?.videoId }
    /// A stream is being requested or prepared.
    var isLoading: Bool { loadTask != nil }
    /// Native plays, is about to, or is handing over: nothing else may start the web video.
    var ownsPlayback: Bool { isActive || isLoading || failure != nil }
    /// Native will show this video but has no picture of it yet.
    func awaitsPicture(_ videoId: String) -> Bool {
        isStarting(videoId) || (isActive && !hasPicture && source?.videoId == videoId)
    }
    func isStarting(_ videoId: String) -> Bool { !isActive && isLoading && source?.videoId == videoId }
    /// The web video of `videoId` has to stay paused, also after its page reloads.
    func holdsPage(_ videoId: String) -> Bool {
        failure?.videoId == videoId || (pageHeld && isStarting(videoId)) || (isActive && source?.videoId == videoId)
    }
    /// The current video's stream is in the player.
    var isStreaming: Bool { isActive && player?.currentItem?.status == .readyToPlay }
    /// The page's suggestion, for "next" while the page itself may be asleep.
    var upNextId: String? { isActive ? model?.upNext?.id : nil }
    static var alwaysNative: Bool {
        UserDefaults.standard.object(forKey: NativeStartPolicy.settingKey) as? Bool ?? true
    }
    private var itemObservers: [NSObjectProtocol] = []
    private var backgroundTask = UIBackgroundTaskIdentifier.invalid
    private var source: Source?
    /// Bumped on every request and exit, so a late answer for an earlier video is ignored.
    private var serial = 0
    private var loadTask: Task<Void, Never>?
    private var deadlineTask: Task<Void, Never>?
    /// The page was told to stay paused while native loads.
    private var pageHeld = false
    /// The player holds the current video's stream, not the previous one's.
    private var hasStream = false
    private var hasPicture = false
    /// Where the video being opened begins.
    private var startPosition = NativeStartPosition()
    /// When the parts of a start were there, for the log.
    private var steps: (since: Date, marks: [(name: String, after: TimeInterval)]) = (Date(), [])
    /// The stream being prepared, to say what it was doing when it took too long.
    private weak var loadingItem: AVPlayerItem?
    /// What the running start carries on from, in case it fails too.
    private var retrying: Position?

    private var player: AVPlayer?
    private var surface: NativePlayerSurface?
    private var model: NativePlayerModel?
    private var overlay: UIHostingController<NativePlayerOverlay>?
    private var container: UIView?
    private weak var pageParent: UIViewController?
    private var fullscreen: NativeFullscreenController? {
        didSet {
            guard (fullscreen == nil) != (oldValue == nil) else { return }
            followRect()
            onFullscreenChange?()
        }
    }
    /// Native covers the whole page, so nobody sees it.
    var isFullscreen: Bool { isActive && fullscreen != nil }
    var onFullscreenChange: (() -> Void)?
    /// What the video was shown as, since when, and what its item had loaded by then.
    private var usage: (place: String, since: Date, item: ObjectIdentifier?, bytes: Int64)?
    private weak var sheet: UIViewController?
    private var countdownTask: Task<Void, Never>?
    private var reclaimedAt = Date.distantPast
    private var detailsTask: Task<Void, Never>?
    private var tracksTask: Task<Void, Never>?
    private var likeTask: Task<Void, Never>?
    private var captionGroup: AVMediaSelectionGroup?
    private var captionOptions: [AVMediaSelectionOption] = []
    private var autoCaption: AutoCaption?
    /// The stream's own tracks have been listed.
    private var hasTracks = false
    private var cueTask: Task<Void, Never>?
    private var audioGroup: AVMediaSelectionGroup?
    private var audioOptions: [AVMediaSelectionOption] = []
    /// Where the last seek is heading, so quick double taps add up.
    private var seekTarget: Double?
    private var resumeAfterScrub = false
    private var uiObserver: Any?
    private var pageRect = CGRect.zero
    private var timeObserver: Any?
    private var statusObservation: NSKeyValueObservation?
    private var controlObservation: NSKeyValueObservation?
    private var externalObservation: NSKeyValueObservation?
    private var observers: [NSObjectProtocol] = []
    private var hasEnded = false
    private var pausedAt = Date.distantPast
    private var resumeAfterInterruption = false
    /// What was watched of the current video, until the page has reported it.
    private var history: WatchHistory?
    /// YouTube's own stream, while 1440p or 2160p from the page's data plays instead.
    private var normalStream: URL?
    /// The page's data plays in place of YouTube's stream, which was refused or late. `normalStream`
    /// is the late one.
    private(set) var isStandIn = false
    var hasNormalStream: Bool { normalStream != nil }
    /// The page's data for a video from a time on, once it can begin.
    var standIn: ((String, Double) async -> URL?)?
    var onStandInCancelled: (() -> Void)?
    /// YouTube's stream still isn't good enough to move to.
    var onReturnFailed: (() -> Void)?
    /// YouTube blocked a video off screen. True if another one was started instead.
    var onBlockedAway: ((String) -> Bool)?
    /// How many were passed over so, to say on return.
    private var passedOver = 0
    /// The running start was refused before, so only the page's data is tried.
    private var standsInOnly = false
    /// Why there is no stream of YouTube's.
    private var refusal: Error?
    #if DEBUG && targetEnvironment(simulator)
    private var simulatedStandIn: URL?
    #endif
    /// What the picture may cost right now.
    private var power = PlaybackPowerPolicy()
    /// A quality was picked by hand for this video.
    private var isHandPicked = false
    /// What the normal stream loaded under a limit of `power`.
    private var soft: SoftStretch?
    private var toldBlocks: [PlaybackPowerPolicy.Block] = []
    /// Where the video is while one stream replaces the other in a paused player.
    private var swapTime: Double?
    /// The stream playback is moving to.
    private var move: Move?
    private var moveTask: Task<Void, Never>?
    private var offersTask: Task<Void, Never>?
    /// The audio track the stream began with, the only one the page's data has.
    private var firstAudio = 0
    private var pickedAudio: Int?
    /// The 1440p/2160p stream is no longer used: why, and whether it broke.
    var onHighResEnd: ((String, Bool) -> Void)?
    /// Something changed that decides whether 1440p/2160p should play.
    var onHighResCheck: (() -> Void)?
    /// The user picked a quality.
    var onHighResPick: (() -> Void)?
    /// Seconds of the 1440p/2160p stream on disk ahead of the playhead.
    var highResAhead: (() -> Double)?
    /// A wait that is going on, for the stall log.
    private var wait: PlaybackStallLog.Entry?
    /// The item in the player has played, so another wait isn't its start.
    private var hasPlayed = false
    private var seekedAt = Date.distantPast
    /// The heights above 1080p the page has for a video.
    var highResOffers: ((String) async -> [Int])?

    init(webViewProvider: @escaping () -> WKWebView?,
         diagnostics: DiagnosticsStore,
         nowPlaying: NowPlayingCenter) {
        self.webViewProvider = webViewProvider
        self.diagnostics = diagnostics
        self.nowPlaying = nowPlaying
        streamRequest = NativeStreamRequest(diagnostics: diagnostics)
        super.init()
        diagnostics.onNetworkChange = { [weak self] in self?.setBufferGoal() }
        UIDevice.current.isBatteryMonitoringEnabled = true
        streamRequest.log = { [weak self] in self?.log($0, level: $1) }
        NotificationCenter.default.addObserver(
            self, selector: #selector(appDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification, object: nil
        )
        NotificationCenter.default.addObserver(
            self, selector: #selector(presentFailure),
            name: UIApplication.didBecomeActiveNotification, object: nil
        )
        NotificationCenter.default.addObserver(
            self, selector: #selector(tellPassedOver),
            name: UIApplication.didBecomeActiveNotification, object: nil
        )
    }

    private func log(_ message: String, level: String = "info") {
        diagnostics.appendLog(script: "native-player", level: level, message: message)
        #if ONLYU_NATIVE_VIDEO_SPIKE && targetEnvironment(simulator)
        print("native-player \(message)")
        fflush(stdout)
        #endif
    }

    private func page(_ call: String, completion: ((Any?) -> Void)? = nil) {
        let js = "(function(){try{var p=window.__onlyuNativePlayer;return p&&!p.passive?p.\(call):null;}catch(e){return null;}})()"
        webViewProvider()?.evaluateJavaScript(js) { result, _ in completion?(result) }
    }

    // MARK: Messages from the page

    /// The button was tapped. `message.videoId` has been checked against the open video.
    func request(_ message: NativePlayerMessage) {
        guard !ownsPlayback, let id = message.videoId, id.isYouTubeVideoID else { return }
        updateRect(message)
        guard pageRect.width > 1 else {
            log("no player position for \(id)", level: "warn")
            return
        }
        source = Source(videoId: id, title: message.title ?? "", channel: message.channel ?? "")
        remember(message)
        page("setState('loading')")
        log("requested \(id) at \(Int(message.time ?? 0))s")
        begin(videoId: id, automatic: false, resume: nil, trigger: .tap)
    }

    private func remember(_ message: NativePlayerMessage) {
        if let hl = message.hl, !hl.isEmpty { streamRequest.language = hl }
        if let gl = message.gl, !gl.isEmpty { streamRequest.region = gl }
    }

    // MARK: Starting by itself

    func videoOpened() { policy.opened() }

    /// Opens the connection the first request will use, without asking for a video.
    func warmUp() {
        if Self.alwaysNative { streamRequest.warmUp() }
    }

    /// Where the player is on a watch page at rest, until the page says so itself: across the
    /// screen, below YouTube's header.
    static func expectedRect(width: CGFloat) -> CGRect {
        CGRect(x: 0, y: 48, width: width, height: (width * 9 / 16).rounded())
    }

    /// Starts for `videoId` if the rules allow. The request is made at once and the video begins
    /// as soon as its stream is there; the page, which may still be loading, stays paused and
    /// follows.
    func autoStart(videoId: String, title: String? = nil, position: NativeStartPosition = NativeStartPosition()) {
        #if ONLYU_NATIVE_VIDEO_SPIKE
        if isOffForTest { return }
        #endif
        guard !ownsPlayback, videoId.isYouTubeVideoID,
              policy.claim(videoId, enabled: Self.alwaysNative) else { return }
        startPosition = position
        start(videoId: videoId, title: title, resume: nil, trigger: .auto)
        let from = position.link.map { " link=\(Int($0))s" } ?? (position.hasProgress ? " partly watched" : "")
        log("requested \(videoId) (automatic\(from))")
    }

    private func start(videoId: String, title: String? = nil, resume: Position?, trigger: NativeRequestLog.Trigger,
                       standsInOnly: Bool = false) {
        source = Source(videoId: videoId, title: title ?? "", channel: "")
        if let host = webViewProvider()?.superview { pageRect = Self.expectedRect(width: host.bounds.width) }
        holdForLoading()
        if UIApplication.shared.applicationState == .background { holdInBackground() }
        begin(videoId: videoId, automatic: true, resume: resume, trigger: trigger, standsInOnly: standsInOnly)
    }

    private func begin(videoId: String, automatic: Bool, resume: Position?, trigger: NativeRequestLog.Trigger,
                       standsInOnly: Bool = false) {
        self.standsInOnly = standsInOnly
        refusal = nil
        serial += 1
        let serial = serial
        retrying = resume
        hasStream = false
        hasPicture = false
        steps = (Date(), [])
        startDeadline(NativeStartLimit.answer)
        loadTask = Task { [weak self] in
            await self?.load(videoId: videoId, serial: serial, automatic: automatic, resume: resume, trigger: trigger)
        }
    }

    private func startDeadline(_ limit: TimeInterval) {
        let serial = serial
        deadlineTask?.cancel()
        deadlineTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(limit))
            guard !Task.isCancelled, let self, serial == self.serial, !self.hasStream else { return }
            let stream = self.loadingItem.map { " \(Self.progress($0))" } ?? ""
            self.fail("It took too long to load.", detail: "no start after \(Int(limit)) s: \(self.stepsText)\(stream)")
        }
    }

    private func mark(_ step: String) {
        guard !steps.marks.contains(where: { $0.name == step }) else { return }
        steps.marks.append((step, Date().timeIntervalSince(steps.since)))
    }

    /// Such as `answer=0.12 playlist=0.31 data=0.80 ready=0.82`: seconds since the start.
    private var stepsText: String {
        steps.marks.map { "\($0.name)=\(String(format: "%.2f", $0.after))" }.joined(separator: " ")
    }

    /// What a stream has received so far. Never an address.
    private nonisolated static func progress(_ item: AVPlayerItem) -> String {
        let events = item.accessLog()?.events ?? []
        let bytes = events.reduce(Int64(0)) { $0 + max(0, $1.numberOfBytesTransferred) }
        let requests = events.reduce(0) { $0 + max(0, $1.numberOfMediaRequests) }
        return "requests=\(requests) kB=\(bytes / 1000)\(streamError(item))"
    }

    private func holdForLoading() {
        onActivate?()
        pageHeld = true
        holdPage()
    }

    /// Also after the page reloaded, which forgets it.
    func holdPage() { page("setState('\(isActive ? "active" : "held")')") }

    /// The page's process died with native on this video. Native starts it again, rather than
    /// the reloaded page playing it.
    func pageLost() {
        guard let videoId = source?.videoId else { return }
        let resume = isActive && hasStream
            ? Position(time: position, rate: player?.defaultRate,
                       playing: player?.timeControlStatus != .paused && !hasEnded)
            : nil
        exit(reason: "web-process-ended", resume: .none)
        guard Self.alwaysNative else { return }
        start(videoId: videoId, resume: resume, trigger: .auto)
        log("requested \(videoId) (page reloaded)")
    }

    /// The page's answer about `videoId`, as soon as it has one.
    private func pageSnapshot(videoId: String, serial: Int, seconds: Double,
                              until ready: (Snapshot) -> Bool) async -> (Snapshot, NativePlayerMessage)? {
        let deadline = Date().addingTimeInterval(seconds)
        var last: (Snapshot, NativePlayerMessage)?
        while Date() < deadline {
            let text = await pageText("snapshot('\(videoId)')")
            guard serial == self.serial else { return nil }
            if let data = text?.data(using: .utf8),
               let shot = try? JSONDecoder().decode(Snapshot.self, from: data),
               let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
               case let .nativePlayer(message)? = BridgeMessage(body: body) {
                last = (shot, message)
                if ready(shot) { return last }
            }
            try? await Task.sleep(for: .milliseconds(200))
            guard serial == self.serial else { return nil }
        }
        return last
    }

    private struct Snapshot: Decodable {
        var live: Bool
        var started: Bool
        /// Where YouTube resumes the video, known before the video itself is there.
        var startAt: Double?
    }

    private func position(in answer: (Snapshot, NativePlayerMessage)?) -> Double? {
        guard let (shot, message) = answer else { return nil }
        return shot.startAt ?? (shot.started ? message.time : nil)
    }

    /// The player moved or changed size on the page.
    func updateRect(_ message: NativePlayerMessage) {
        remember(message)
        // The card's page layout is not where the player goes back to.
        guard !isCardShown() else { return }
        guard let x = message.x, let y = message.y, let width = message.width, let height = message.height,
              width > 1, height > 1, let webView = webViewProvider() else { return }
        let viewport = message.viewportWidth ?? 0
        let scale = viewport > 1 ? webView.bounds.width / CGFloat(viewport) : 1
        pageRect = CGRect(x: CGFloat(x) * scale, y: CGFloat(y) * scale,
                          width: CGFloat(width) * scale, height: CGFloat(height) * scale)
        layoutContainer()
    }

    /// The page measures its player only while that is where native goes.
    private func followRect() {
        guard isActive else { return }
        page("followRect(\(fullscreen == nil && model?.isCard != true))")
    }

    private func layoutContainer() {
        // In full screen, or on the card, the player belongs to that view.
        guard fullscreen == nil, model?.isCard != true, let container else { return }
        container.frame = pageRect
        container.superview?.bringSubviewToFront(container)
    }

    // MARK: Loading

    private func load(videoId: String, serial: Int, automatic: Bool, resume: Position?,
                      trigger: NativeRequestLog.Trigger) async {
        var manifest: URL?
        do {
            if resume == nil, !standsInOnly {
                if forces("start") { throw NativeStreamRefusal(reason: "Forced for testing.") }
                if forces("block") {
                    await simulateStandIn(videoId)
                    throw NativeStreamRefusal(reason: "Forced bot check for testing.", isBlock: true)
                }
            }
            // Refused before: not asked again.
            if !standsInOnly { manifest = try await streamRequest.manifest(videoId: videoId, trigger: trigger) }
        } catch {
            guard serial == self.serial else { return }
            // Only the page may know that this is a live stream.
            var live = (error as? NativeStreamRefusal)?.isLive == true
            if !live, error is NativeStreamRefusal {
                let shot = await pageSnapshot(videoId: videoId, serial: serial, seconds: 3, until: { _ in true })
                guard serial == self.serial else { return }
                live = shot?.0.live == true
            }
            guard !live, automatic, canStandIn else { return failRequest(error, live: live) }
            refusal = error
            log("the page's data stands in: \((error as? NativeStreamRefusal)?.reason ?? Self.describe(error))", level: "warn")
        }
        guard serial == self.serial else { return }
        #if DEBUG && targetEnvironment(simulator)
        if simulatesStandIn, let manifest { simulatedStandIn = manifest }
        #endif
        mark("answer")
        startDeadline(NativeStartLimit.stream(isNext: false))
        guard let (player, from) = await firstReady(manifest, videoId: videoId, resume: resume,
                                                       mayStandIn: automatic, serial: serial),
              let item = player.currentItem else { return }
        if automatic || from != nil {
            var time = from ?? resume?.time
            if time == nil {
                let wait = startPosition.pageWait
                let answer = wait > 0
                    ? await pageSnapshot(videoId: videoId, serial: serial, seconds: wait,
                                         until: { $0.startAt != nil || $0.started || $0.live })
                    : nil
                guard serial == self.serial else { return }
                time = startPosition.begin(page: position(in: answer))
            }
            activate(player: player, item: item, time: time ?? 0, playing: resume?.playing ?? true,
                     rate: resume?.rate ?? 1, isResume: resume != nil, standsInFor: from == nil ? nil : .some(manifest))
            guard isActive, serial == self.serial else { return }
            // The page's own position moves along with what it loads.
            await followPage(videoId: videoId, serial: serial, corrects: resume == nil && from == nil)
            return
        }
        // Now the web video stops, and says where it was.
        page("handover('\(videoId)')") { [weak self] result in
            guard let self, serial == self.serial else { return }
            guard let text = result as? String,
                  let answer = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
                  answer["ok"] as? Bool == true else {
                self.fail("YouTube's page didn't hand the video over.", detail: "handover refused by the page")
                return
            }
            // A held web video is paused because native asked, not the user.
            let playing = self.pageHeld || (answer["playing"] as? Bool ?? true)
            self.activate(player: player, item: item,
                          time: resume?.time ?? (answer["time"] as? NSNumber)?.doubleValue ?? 0,
                          playing: resume?.playing ?? playing,
                          rate: resume?.rate ?? (answer["rate"] as? NSNumber)?.floatValue ?? 1,
                          isResume: resume != nil)
            self.loadDetails(serial: serial)
        }
    }

    /// The page gets to a video in its own time: then its own is paused, and its details are read.
    /// `corrects`: it may still say that the video was partly watched.
    private func followPage(videoId: String, serial: Int, corrects: Bool) async {
        let first = await pageSnapshot(videoId: videoId, serial: serial, seconds: 25, until: { _ in true })
        guard serial == self.serial else { return }
        guard let (shot, message) = first else {
            log("the page didn't follow \(videoId)", level: "warn")
            return
        }
        guard !shot.live else { return failRequest(NativeStreamRefusal(reason: ""), live: true) }
        mark("page")
        if let title = message.title, !title.isEmpty { source?.title = title }
        source?.channel = message.channel ?? ""
        model?.title = source?.title ?? ""
        model?.channel = message.channel ?? ""
        updateRect(message)
        page("handover('\(videoId)')")
        page("setState('active')")
        model?.queuedNext = queuedNext?()
        publish()
        reportPlaying()
        loadDetails(serial: serial)
        guard corrects, startPosition.link == nil else { return }
        let known = await pageSnapshot(videoId: videoId, serial: serial, seconds: 10,
                                       until: { $0.startAt != nil || $0.started })
        guard serial == self.serial, !hasEnded, let time = startPosition.correction(
            page: position(in: known), at: position, hasSought: seekTarget != nil || seekedAt > steps.since) else { return }
        log("the page resumes at \(Int(time))s")
        seek(to: time)
    }

    /// Notes when the parts of a stream arrive. YouTube's stream server is sometimes seconds late
    /// with one of them.
    private func watchStream(_ item: AVPlayerItem, serial: Int) {
        loadingItem = item
        Task { [weak self] in
            guard (try? await (item.asset as? AVURLAsset)?.load(.variants)) != nil,
                  let self, serial == self.serial else { return }
            self.mark("playlist")
        }
    }

    private var wantsVoiceBoost: Bool { UserDefaults.standard.bool(forKey: NativePlayerModel.voiceBoostKey) }

    /// With Picture in Picture pushed to the side, sound that goes through a mix drifts from the picture
    /// at any speed but 1x (docs/VOICE_BOOST.md). iOS doesn't say when it is there, so this is all of it.
    private var avoidsMix: Bool { model?.isPiP == true && player.map { $0.defaultRate != 1 } == true }

    /// The mix is only there for voice boost. An item that has it from the start loses no sound to it.
    private func makeItem(_ url: URL) -> AVPlayerItem {
        let item = AVPlayerItem(url: url)
        if wantsVoiceBoost, !avoidsMix { item.audioMix = VoiceBoost.mix() }
        return item
    }

    /// After a change of voice boost, speed or Picture in Picture. Adding or removing the mix loses about
    /// 0.25 s of sound, so one that is only turned off stays.
    private func updateMix() {
        guard let item = player?.currentItem else { return }
        if avoidsMix {
            guard item.audioMix != nil else { return }
            log("voice boost paused in picture in picture, so far: \(VoiceBoost.report(item.audioMix))")
            item.audioMix = nil
        } else if wantsVoiceBoost, item.audioMix == nil {
            guard let mix = VoiceBoost.mix() else { return }
            item.audioMix = mix
        } else {
            VoiceBoost.turn(item.audioMix, on: wantsVoiceBoost)
            return
        }
        // The stream being moved to was made for how it was.
        restartMove()
    }

    private var canStandIn: Bool {
        NativeStandIn.isWanted(after: 0, streamIsLost: true, isAway: UIApplication.shared.applicationState == .background,
                               isSupported: NativeHighResPlayback.isSupported && standIn != nil)
    }

    /// The page's data as an item, and where it begins. Waits for the page to get to the video.
    private func openStandIn(videoId: String, time known: Double?, serial: Int) async -> (item: AVPlayerItem, time: Double)? {
        startDeadline(NativeStartLimit.pageData)
        mark("page-data")
        var time = known
        if time == nil {
            let wait = max(startPosition.pageWait, NativeStartLimit.pageData)
            let answer = await pageSnapshot(videoId: videoId, serial: serial, seconds: wait, until: { _ in true })
            guard !Task.isCancelled, serial == self.serial else { return nil }
            time = startPosition.begin(page: position(in: answer))
        }
        guard let time, let url = await standIn?(videoId, time), !Task.isCancelled, serial == self.serial else { return nil }
        mark("page-ready")
        var stream = url
        #if DEBUG && targetEnvironment(simulator)
        // No VP9 decoder here: YouTube's stream plays for it, to see everything around it work.
        if let other = simulatedStandIn { stream = other }
        #endif
        let item = makeItem(stream)
        item.preferredForwardBufferDuration = 20
        return (item, time)
    }

    /// `late`: YouTube's stream, if there is one to go to later.
    private func standsIn(for late: URL?, in player: AVPlayer) {
        isStandIn = true
        normalStream = late
        // A TV can't reach it.
        player.allowsExternalPlayback = late != nil
        log("plays from the page's data\(late == nil ? "" : ", until YouTube's stream is there")")
    }

    #if DEBUG && targetEnvironment(simulator)
    private var simulatesStandIn: Bool { ProcessInfo.processInfo.environment["ONLYU_HIGHRES_SWAP"] == "same" }
    private func simulateStandIn(_ videoId: String) async {
        if simulatesStandIn { simulatedStandIn = try? await streamRequest.manifest(videoId: videoId, trigger: .auto) }
    }
    #else
    private func simulateStandIn(_ videoId: String) async {}
    #endif

    private func makePlayer(_ item: AVPlayerItem) -> AVPlayer {
        let player = AVPlayer(playerItem: item)
        player.actionAtItemEnd = .pause
        player.audiovisualBackgroundPlaybackPolicy = .continuesIfPossible
        return player
    }

    /// A player with the stream ready: from the first try, a second one, or the page's data, which then
    /// also says where it begins. Nil once all failed or another video took over; the deadline ends an
    /// endless wait.
    private func firstReady(_ manifest: URL?, videoId: String, resume: Position?, mayStandIn: Bool,
                            serial: Int) async -> (player: AVPlayer, standInTime: Double?)? {
        func open(_ manifest: URL) -> AVPlayer {
            let item = makeItem(manifest)
            watchStream(item, serial: serial)
            return makePlayer(item)
        }
        let since = Date()
        var tries = manifest.map { [open($0)] } ?? []
        var page: (player: AVPlayer, time: Double)?
        var pageTask: Task<Void, Never>?
        var pageIsOver = false
        defer {
            tries.forEach { $0.replaceCurrentItem(with: nil) }
            page?.player.replaceCurrentItem(with: nil)
            pageTask?.cancel()
        }
        while true {
            if let ready = page, ready.player.currentItem?.status == .readyToPlay {
                page = nil
                mark("ready")
                return (ready.player, ready.time)
            }
            if !forces("slow"), let index = tries.firstIndex(where: { $0.currentItem?.status == .readyToPlay }) {
                mark("ready")
                if tries.count > 1 { log("late stream: try \(index + 1) was ready first") }
                if pageTask != nil { onStandInCancelled?() }
                return (tries.remove(at: index), nil)
            }
            let isLost = tries.allSatisfy { $0.currentItem?.status == .failed }
            if let item = page?.player.currentItem, item.status == .failed {
                log("page data: \(item.error.map(Self.describe) ?? "unknown")", level: "warn")
                page = nil
                pageIsOver = true
                onStandInCancelled?()
            }
            if pageTask == nil, mayStandIn, NativeStandIn.isWanted(
                after: Date().timeIntervalSince(since), streamIsLost: isLost,
                isAway: UIApplication.shared.applicationState == .background,
                isSupported: NativeHighResPlayback.isSupported && standIn != nil) {
                pageTask = Task { [weak self] in
                    let opened = await self?.openStandIn(videoId: videoId, time: resume?.time, serial: serial)
                    guard !Task.isCancelled, let self, serial == self.serial else { return }
                    if let opened { page = (self.makePlayer(opened.item), opened.time) } else { pageIsOver = true }
                }
            }
            if isLost, pageTask == nil || pageIsOver {
                if let item = tries.last?.currentItem { failStream(item) } else {
                    failRequest(refusal ?? NativeStreamRefusal(reason: "The page's data didn't come."), live: false)
                }
                return nil
            }
            if tries.contains(where: { $0.currentItem?.loadedTimeRanges.isEmpty == false }) { mark("data") }
            if let manifest, NativeStartLimit.wantsSecondTry(after: Date().timeIntervalSince(since), tries: tries.count) {
                mark("again")
                tries.append(open(manifest))
            }
            try? await Task.sleep(for: .milliseconds(20))
            guard serial == self.serial else { return nil }
        }
    }

    private func failStream(_ item: AVPlayerItem) {
        fail("The video stream couldn't be loaded.",
             detail: "stream not ready: \(item.error.map(Self.describe) ?? "unknown")\(Self.streamError(item))")
    }

    private func failRequest(_ error: Error, live: Bool) {
        if live {
            fail("The native player doesn't support live video.", detail: "live", cause: .live)
        } else if let refusal = error as? NativeStreamRefusal {
            fail(refusal.reason, detail: refusal.isBlock ? "blocked" : "refused",
                 cause: refusal.isBlock ? .blocked : .other)
        } else {
            fail("YouTube couldn't be reached.", detail: "request failed: \(Self.describe(error))")
        }
    }

    /// `ONLYU_NATIVE_FAIL=start|play|next` (Debug) makes that step fail, `block` answers each
    /// request like a bot check, and `slow` never gets a stream ready. A restart after the page reloaded isn't failed.
    private func forces(_ step: String) -> Bool {
        #if ONLYU_NATIVE_VIDEO_SPIKE
        if Self.forcedForTest == step { return true }
        #endif
        #if DEBUG
        return ProcessInfo.processInfo.environment["ONLYU_NATIVE_FAIL"] == step
        #else
        return false
        #endif
    }

    // MARK: Failure

    /// Everything that goes wrong ends here: playback stops and the web player takes over. With
    /// the setting off it is the user's choice already, so it carries on at once.
    private func fail(_ reason: String, detail: String, cause: Cause = .other) {
        guard let source else { return }
        log("failed (\(detail)): \(reason)", level: "error")
        guard Self.alwaysNative else {
            if isActive {
                exit(reason: "failed", resume: hasStream ? .current : .fromStart)
            } else {
                let wasHeld = pageHeld
                cancelLoading(reason: "failed")
                if wasHeld { onUseWeb?(source.videoId, nil, nil, true) }
            }
            log("fell back to web (\(detail))")
            showMessage(cause.message)
            onStartResolved?()
            return
        }
        let time: Double?
        let rate: Float?
        var playing: Bool
        if isActive {
            // A failed item can already have lost its position. A next video begins at 0.
            time = hasStream ? (position > 0 ? position : model?.time ?? 0) : 0
            rate = player?.defaultRate
            // It may have paused itself just before the failure arrived.
            playing = !hasStream || (!hasEnded && (player?.timeControlStatus != .paused
                || Date().timeIntervalSince(pausedAt) < 1.5))
        } else {
            time = retrying?.time
            rate = retrying?.rate
            playing = retrying?.playing ?? true
        }
        if UIApplication.shared.applicationState == .background { playing = false }
        let readsPage = !isActive && retrying?.time == nil
        var failure = Failure(videoId: source.videoId, cause: cause, detail: detail, time: time,
                              rate: rate, playing: playing, awaitsTime: readsPage)
        failure.mayStandIn = UIApplication.shared.applicationState == .background && cause != .live
        self.failure = failure
        if isActive {
            exit(reason: "failed", resume: .held)
        } else {
            onActivate?()
            stopLoading()
            if UIApplication.shared.applicationState == .background { PlaybackAudioSession.restoreForeground() }
            holdPage()
        }
        if readsPage { readTime(for: failure) }
        onStartResolved?()
        presentFailure()
    }

    /// Where the page is, for a start that failed. The hand-over waits for this, 1 s at most.
    private func readTime(for failure: Failure) {
        page("snapshot('\(failure.videoId)')") { [weak self] result in
            guard let self, self.failure?.id == failure.id, self.failure?.awaitsTime == true else { return }
            if let text = result as? String,
               let body = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
               let time = (body["time"] as? NSNumber)?.doubleValue {
                self.failure?.time = time
            }
            self.failure?.awaitsTime = false
            self.presentFailure()
        }
        failureTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled, let self, self.failure?.id == failure.id else { return }
            self.failure?.awaitsTime = false
            self.presentFailure()
        }
    }

    /// Says what was passed over with the phone locked.
    @objc private func tellPassedOver() {
        guard passedOver > 0 else { return }
        showMessage(passedOver == 1 ? "YouTube blocked a video while you were away. It\u{2019}s still in the queue."
                                    : "YouTube blocked \(passedOver) videos while you were away. They\u{2019}re still in the queue.")
        passedOver = 0
    }

    /// Hands a failed video to the web player, once the app is in front.
    @objc private func presentFailure() {
        guard let failure, !failure.awaitsTime, UIApplication.shared.applicationState == .active else { return }
        self.failure = nil
        failureTask?.cancel()
        if failure.mayStandIn, canStandIn {
            log("the page's data stands in (\(failure.detail))", level: "warn")
            startPosition = NativeStartPosition()
            return start(videoId: failure.videoId, resume: Position(time: failure.time, rate: failure.rate, playing: failure.playing),
                         trigger: .auto, standsInOnly: true)
        }
        log("fell back to web (\(failure.detail))")
        onUseWeb?(failure.videoId, failure.time, failure.rate, failure.playing)
        showMessage(failure.cause.message)
    }

    /// Another video opened, or this one closed.
    func clearFailure() {
        guard failure != nil else { return }
        failure = nil
        failureTask?.cancel()
        page("setState('idle')")
    }

    /// Shown for 4 s at the foot of the screen, above the queue pill and the miniplayer card.
    private func showMessage(_ text: String) {
        guard let webView = webViewProvider(), !webView.isHidden, let host = webView.superview else { return }
        let label = UILabel()
        label.text = "  \(text)  "
        label.font = .preferredFont(forTextStyle: .footnote)
        label.textColor = .white
        label.backgroundColor = UIColor(white: 0.15, alpha: 0.95)
        label.textAlignment = .center
        label.numberOfLines = 0
        label.layer.cornerRadius = 10
        label.clipsToBounds = true
        let fit = label.sizeThatFits(CGSize(width: host.bounds.width - 32, height: .greatestFiniteMagnitude))
        let size = CGSize(width: min(fit.width, host.bounds.width - 32), height: fit.height + 20)
        var frame = CGRect(x: (host.bounds.width - size.width) / 2,
                           y: host.bounds.height - size.height - host.safeAreaInsets.bottom - 64,
                           width: size.width, height: size.height)
        if isCardShown(), frame.intersects(webView.frame) { frame.origin.y = webView.frame.minY - size.height - 8 }
        label.frame = frame
        host.addSubview(label)
        UIAccessibility.post(notification: .announcement, argument: text)
        UIView.animate(withDuration: 0.3, delay: 4, options: [], animations: { label.alpha = 0 },
                       completion: { _ in label.removeFromSuperview() })
    }

    // MARK: Active

    private func activate(player: AVPlayer, item: AVPlayerItem, time: Double, playing: Bool,
                          rate: Float, isResume: Bool, standsInFor late: URL?? = nil) {
        guard let webView = webViewProvider(), let parent = Self.viewController(of: webView) else {
            fail("The player couldn't be shown.", detail: "no view to show the player in")
            return
        }
        let serial = serial
        loadTask = nil
        deadlineTask?.cancel()
        isActive = true
        hasStream = true
        if let late { standsIn(for: late, in: player) }
        pageHeld = false
        hasEnded = false
        resumeAfterInterruption = false
        isHandPicked = false
        soft = nil
        onActivate?()
        if !PlaybackAudioSession.activateExclusive() {
            log("audio session not exclusive: \(PlaybackAudioSession.lastErrorDescription ?? "-")", level: "warn")
        }

        let model = NativePlayerModel()
        model.speed = rate
        model.title = source?.title ?? ""
        model.channel = source?.channel ?? ""
        let surface = NativePlayerSurface()
        surface.onPiPPossible = { [weak model] in model?.pipPossible = $0 }
        surface.onPiPChange = { [weak self] active in self?.pipChanged(active) }
        surface.onPiPRestore = { [weak self] in self?.onRestoreFromPiP?() }
        surface.onPiPFailure = { [weak self] in self?.log("picture in picture failed: \($0)", level: "warn") }
        let overlay = UIHostingController(rootView: NativePlayerOverlay(model: model, controls: self))
        overlay.safeAreaRegions = []
        overlay.view.backgroundColor = .clear

        let container = UIView(frame: pageRect)
        container.backgroundColor = .black
        container.clipsToBounds = true
        container.accessibilityIdentifier = "onlyu-native-player"
        for view in [surface, overlay.view!] {
            view.frame = container.bounds
            view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            container.addSubview(view)
        }
        parent.addChild(overlay)
        webView.scrollView.addSubview(container)
        overlay.didMove(toParent: parent)

        self.player = player
        self.model = model
        model.onShowControls = { [weak self] in self?.catchUpModel() }
        self.surface = surface
        self.overlay = overlay
        self.container = container
        pageParent = parent
        surface.attach(player)
        let away = UIApplication.shared.applicationState == .background
        // As in `appDidEnterBackground`: attached, iOS would pause it.
        if away { surface.playerLayer.player = nil }
        observe(item: item)
        observe(player: player)
        observeSystem()
        nowPlaying.attach(.native, self)
        page("setState('active')")

        if let videoId { history = WatchHistory(videoId: videoId) }
        player.defaultRate = rate
        player.seek(to: CMTime(seconds: max(0, time), preferredTimescale: 600),
                    toleranceBefore: .zero, toleranceAfter: CMTime(seconds: 0.5, preferredTimescale: 600))
        if playing { player.play() }
        model.time = max(0, time)
        model.isPlaying = playing
        model.showControls()
        publish()
        loadTracks(item: item)
        log("switched at \(Int(time))s playing=\(playing ? 1 : 0) rate=\(rate)")
        watchFirstFrame(serial: serial)
        if isCardShown() { setCard(true) }
        reportPlaying()
        onStartResolved?()
        if away {
            // Long enough for its audio to keep the app running.
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(3))
                if let self, serial == self.serial { self.releaseBackground() }
            }
        } else {
            releaseBackground()
        }
        if forces("play"), !isResume {
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(8))
                if let self, serial == self.serial { self.failed("forced for testing") }
            }
        }
    }

    private func reportPlaying() {
        guard let source else { return }
        onPlaying?(PlayerEvent(dictionary: [
            "event": "playing", "videoId": source.videoId, "title": source.title,
            "channel": source.channel, "duration": duration, "currentTime": position
        ]))
    }

    // MARK: The next video, in the same player

    /// Replaces the stream without waiting for the page, which may be asleep off screen. The
    /// view, Picture in Picture and full screen stay as they are.
    func switchTo(videoId: String) {
        guard isActive, let player, let model, videoId.isYouTubeVideoID else { return }
        forgetHighRes()
        endWait(gaveUp: true)
        reportHistory(final: true)
        history = nil
        serial += 1
        let serial = serial
        loadTask?.cancel()
        countdownTask?.cancel()
        detailsTask?.cancel()
        tracksTask?.cancel()
        likeTask?.cancel()
        policy.opened()
        _ = policy.claim(videoId, enabled: Self.alwaysNative)
        hasStream = false
        refusal = nil
        steps = (Date(), [])
        startDeadline(NativeStartLimit.stream(isNext: true))
        holdInBackground()
        noteUsage(ending: true)
        player.pause()
        removeItemObservers()
        sheet?.dismiss(animated: false)
        source = Source(videoId: videoId, title: "", channel: "")
        hasEnded = false
        seekTarget = nil
        stopCues()
        autoCaption = nil
        hasTracks = false
        captionGroup = nil
        captionOptions = []
        audioGroup = nil
        audioOptions = []
        firstAudio = 0
        pickedAudio = nil
        isHandPicked = false
        soft = nil
        offersTask?.cancel()
        model.clearVideo()
        log("switching to \(videoId)")
        loadTask = Task { [weak self] in
            await self?.loadNext(videoId: videoId, serial: serial)
        }
    }

    private func loadNext(videoId: String, serial: Int) async {
        var manifest: URL?
        do {
            if forces("next") { throw NativeStreamRefusal(reason: "Forced for testing.") }
            if forces("block") {
                await simulateStandIn(videoId)
                throw NativeStreamRefusal(reason: "Forced bot check for testing.", isBlock: true)
            }
            manifest = try await streamRequest.manifest(videoId: videoId, trigger: .next)
        } catch {
            guard serial == self.serial else { return }
            let live = (error as? NativeStreamRefusal)?.isLive == true
            if !live, error is NativeStreamRefusal, passOver() { return }
            guard !live, canStandIn else { return failRequest(error, live: live) }
            refusal = error
            log("the page's data stands in: \((error as? NativeStreamRefusal)?.reason ?? Self.describe(error))", level: "warn")
        }
        guard serial == self.serial else { return }
        mark("answer")
        guard let (item, late) = await nextReady(manifest, videoId: videoId, serial: serial), let player else { return }
        if let late { standsIn(for: late, in: player) }
        hasStream = true
        deadlineTask?.cancel()
        observe(item: item)
        history = WatchHistory(videoId: videoId)
        player.play()
        publish()
        reclaimLockScreen("next video")
        loadTracks(item: item)
        reportPlaying()
        releaseBackground()
        log("next video ready (\(stepsText))")
        await followPage(videoId: videoId, serial: serial, corrects: false)
        guard serial == self.serial else { return }
        loadTask = nil
        reclaimLockScreen("page followed")
    }

    /// The next video's item, loaded in the running player: YouTube's stream, or the page's data, which
    /// then also says what it stands in for. Nil once all failed or another video took over.
    private func nextReady(_ manifest: URL?, videoId: String, serial: Int) async -> (item: AVPlayerItem, standsInFor: URL??)? {
        func open(_ manifest: URL) -> AVPlayerItem {
            let item = makeItem(manifest)
            watchStream(item, serial: serial)
            // Off screen it starts low.
            item.preferredMaximumResolution = ceiling
            if power.height != nil { soft = SoftStretch(from: 0) }
            player?.replaceCurrentItem(with: item)
            return item
        }
        let since = Date()
        var item = manifest.map(open)
        var isPage = false
        var opened: AVPlayerItem?
        var pageTask: Task<Void, Never>?
        var pageIsOver = false
        defer { pageTask?.cancel() }
        while true {
            if let item, item.status == .readyToPlay, isPage || !forces("slow") {
                mark("ready")
                if pageTask != nil, !isPage { onStandInCancelled?() }
                return (item, isPage ? .some(manifest) : nil)
            }
            if item?.loadedTimeRanges.isEmpty == false { mark("data") }
            if isPage, item?.status == .failed {
                log("page data: \(item?.error.map(Self.describe) ?? "unknown")", level: "warn")
                isPage = false
                pageIsOver = true
                onStandInCancelled?()
                item = manifest.map(open)
            }
            let isLost = !isPage && (item == nil || item?.status == .failed)
            if pageTask == nil, NativeStandIn.isWanted(
                after: Date().timeIntervalSince(since), streamIsLost: isLost,
                isAway: UIApplication.shared.applicationState == .background,
                isSupported: NativeHighResPlayback.isSupported && standIn != nil) {
                pageTask = Task { [weak self] in
                    let answer = await self?.openStandIn(videoId: videoId, time: 0, serial: serial)
                    guard !Task.isCancelled else { return }
                    if let answer { opened = answer.item } else { pageIsOver = true }
                }
            }
            if let page = opened {
                opened = nil
                isPage = true
                soft = nil
                item = page
                player?.replaceCurrentItem(with: page)
            }
            if isLost, !isPage, pageTask == nil || pageIsOver {
                if let item { failStream(item) } else {
                    failRequest(refusal ?? NativeStreamRefusal(reason: "The page's data didn't come."), live: false)
                }
                return nil
            }
            try? await Task.sleep(for: .milliseconds(20))
            guard serial == self.serial else { return nil }
        }
    }

    private func holdInBackground() {
        releaseBackground()
        backgroundTask = UIApplication.shared.beginBackgroundTask { [weak self] in self?.releaseBackground() }
    }

    private func releaseBackground() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    // MARK: Miniplayer card

    /// Moves the player between the page and the whole card.
    func setCard(_ card: Bool) {
        guard isActive, let container, let model, let webView = webViewProvider() else { return }
        if card {
            setFullscreen(false)
            sheet?.dismiss(animated: false)
            container.removeFromSuperview()
            webView.addSubview(container)
            container.frame = webView.bounds
            container.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            model.isCard = true
            followRect()
            noteUsage()
            updatePower()
        } else {
            guard model.isCard else { return }
            model.isCard = false
            followRect()
            noteUsage()
            updatePower()
            container.removeFromSuperview()
            container.autoresizingMask = []
            webView.scrollView.addSubview(container)
            layoutContainer()
            model.showControls()
            // Started on the card, or the page changed since: ask where the player goes.
            let serial = serial
            guard let videoId else { return }
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(350))
                guard let self, serial == self.serial,
                      let (_, message) = await self.pageSnapshot(videoId: videoId, serial: serial, seconds: 3,
                                                                 until: { _ in true }) else { return }
                self.updateRect(message)
            }
        }
    }

    // MARK: Tracks and details

    private func loadTracks(item: AVPlayerItem) {
        let serial = serial
        tracksTask = Task { [weak self] in
            let asset = item.asset
            let legible = try? await asset.loadMediaSelectionGroup(for: .legible)
            let audible = try? await asset.loadMediaSelectionGroup(for: .audible)
            let variants = (try? await (asset as? AVURLAsset)?.load(.variants)) ?? []
            guard let self, serial == self.serial, let model = self.model else { return }

            var sizes: [Int: CGSize] = [:]
            for size in variants.compactMap({ $0.videoAttributes?.presentationSize }) {
                let height = Int(min(size.width, size.height))
                guard height > 0 else { continue }
                if size.width * size.height > (sizes[height]?.width ?? 0) * (sizes[height]?.height ?? 0) {
                    sizes[height] = size
                }
            }
            var codecs: [String: Int] = [:]
            for video in variants.compactMap(\.videoAttributes) {
                let height = Int(min(video.presentationSize.width, video.presentationSize.height))
                for codec in video.codecTypes { codecs[Self.fourCC(codec), default: 0] = max(codecs[Self.fourCC(codec)] ?? 0, height) }
            }
            self.logFormat(item)
            self.noteUsage()
            model.qualities = sizes.keys.sorted(by: >).map { VideoQuality(height: $0, size: sizes[$0]!) }
            self.applyCeiling()

            self.captionGroup = legible
            self.captionOptions = legible.map {
                AVMediaSelectionGroup.mediaSelectionOptions(from: $0.options, withoutMediaCharacteristics: [.containsOnlyForcedSubtitles])
            } ?? []
            // Captions are off unless the viewer turned them on before.
            self.player?.appliesMediaSelectionCriteriaAutomatically = false
            self.hasTracks = true
            self.listCaptions()

            self.audioGroup = audible
            self.audioOptions = audible?.options ?? []
            model.audioTracks = self.audioOptions.map(\.displayName)
            if let audible, let selected = item.currentMediaSelection.selectedMediaOption(in: audible) {
                model.audioTrack = self.audioOptions.firstIndex(of: selected) ?? 0
                self.firstAudio = model.audioTrack
                // Picked while the other stream played.
                if let picked = self.pickedAudio, self.audioOptions.indices.contains(picked) {
                    item.select(self.audioOptions[picked], in: audible)
                    model.audioTrack = picked
                }
            }
            self.log("tracks: captions=\(self.captionOptions.count) audio=\(self.audioOptions.count) " +
                     "qualities=\(model.qualities.map { String($0.height) }.joined(separator: ",")) " +
                     "codecs=\(codecs.sorted { $0.key < $1.key }.map { "\($0.key):\($0.value)" }.joined(separator: ","))")
            self.onHighResCheck?()
        }
    }

    /// The stream's tracks, then the automatic one. Both arrive in their own time.
    private func listCaptions() {
        guard hasTracks, let model else { return }
        model.captions = captionOptions.map(\.displayName) + (autoCaption.map { [$0.name] } ?? [])
        applyCaption(UserDefaults.standard.bool(forKey: NativePlayerModel.captionsOnKey)
                     ? model.caption ?? preferredCaption() : nil)
    }

    /// The remembered language, then the phone's, then the first. The stream's own tracks are
    /// preferred to the automatic one.
    private func preferredCaption() -> Int? {
        guard !captionOptions.isEmpty else { return autoCaption == nil ? nil : 0 }
        let wanted = [UserDefaults.standard.string(forKey: NativePlayerModel.captionsLanguageKey),
                      Locale.preferredLanguages.first].compactMap { $0 }
        for tag in wanted {
            let language = String(tag.prefix(while: { $0 != "-" }))
            if let index = captionOptions.firstIndex(where: { $0.extendedLanguageTag == tag })
                ?? captionOptions.firstIndex(where: { $0.extendedLanguageTag?.hasPrefix(language) == true }) {
                return index
            }
        }
        return 0
    }

    private func applyCaption(_ index: Int?) {
        let option = index.flatMap { captionOptions.indices.contains($0) ? captionOptions[$0] : nil }
        if let group = captionGroup, !isHighRes { player?.currentItem?.select(option, in: group) }
        let automatic = autoCaption != nil && index == captionOptions.count
        model?.caption = option != nil || automatic ? index : nil
        if automatic {
            loadCues()
        } else {
            stopCues()
        }
    }

    private func stopCues() {
        cueTask?.cancel()
        cueTask = nil
        model?.cues = []
        model?.captionText = ""
    }

    private func loadCues() {
        guard cueTask == nil, model?.cues.isEmpty == true else { return }
        let serial = serial
        cueTask = Task { [weak self] in
            for _ in 0..<24 {
                guard let self, serial == self.serial, let videoId = self.videoId,
                      videoId.isYouTubeVideoID else { return }
                let answer = await self.pageText("autoCaptions('\(videoId)')")
                guard !Task.isCancelled, serial == self.serial else { return }
                if let data = answer?.data(using: .utf8),
                   let cues = try? JSONDecoder().decode([CaptionCue].self, from: data) {
                    self.model?.cues = cues
                    self.catchUpModel()
                    self.log("auto captions: \(cues.count) lines")
                    return
                }
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled else { return }
            }
            guard let self, serial == self.serial else { return }
            self.log("auto captions didn't load", level: "warn")
            self.cueTask = nil
            self.model?.caption = nil
            self.showMessage("Auto-generated captions aren't available; try the web player")
        }
    }

    /// Chapters, preview frames and the suggestion, read from the page. It may lag behind the
    /// video, so it is asked a few times.
    private func loadDetails(serial: Int) {
        loadOffers(serial: serial)
        detailsTask = Task { [weak self] in
            for delay in [0.0, 1.5, 4.0] {
                try? await Task.sleep(for: .seconds(delay))
                guard let self, serial == self.serial, let videoId = self.videoId, videoId.isYouTubeVideoID else { return }
                let answer = await withCheckedContinuation { continuation in
                    self.page("details('\(videoId)')") { continuation.resume(returning: $0 as? String) }
                }
                guard serial == self.serial, let model = self.model else { return }
                guard let data = answer?.data(using: .utf8),
                      let details = try? JSONDecoder().decode(VideoDetails.self, from: data),
                      details.videoId == videoId else { continue }
                if !details.chapters.isEmpty { model.chapters = details.chapters }
                if let storyboard = details.storyboard { model.storyboard = storyboard }
                if let upNext = details.upNext { model.upNext = upNext }
                if let like = details.likeState { model.likeState = like }
                if let counts = details.counts { model.counts = counts }
                if let automatic = details.autoCaption, self.autoCaption == nil {
                    self.autoCaption = automatic
                    self.listCaptions()
                }
                if model.storyboard != nil, model.upNext != nil {
                    self.log("details: chapters=\(model.chapters.count) previews=1 upNext=1")
                    return
                }
            }
            guard let self, serial == self.serial, let model = self.model else { return }
            self.log("details: chapters=\(model.chapters.count) previews=\(model.storyboard == nil ? 0 : 1) " +
                     "upNext=\(model.upNext == nil ? 0 : 1)")
        }
    }

    /// For a video that began while the page slept.
    func refreshOffers() {
        if isStreaming, highQualities.isEmpty { loadOffers(serial: serial) }
    }

    /// The page's own list of qualities, which may take a moment to fill.
    private func loadOffers(serial: Int) {
        offersTask?.cancel()
        offersTask = Task { [weak self] in
            for delay in [0.0, 1, 2, 4, 8] {
                try? await Task.sleep(for: .seconds(delay))
                guard !Task.isCancelled, let self, serial == self.serial, let videoId = self.videoId,
                      let ask = self.highResOffers else { return }
                let heights = await ask(videoId)
                guard !Task.isCancelled, serial == self.serial, let model = self.model else { return }
                guard !heights.isEmpty else { continue }
                model.highQualities = heights
                self.log("page offers \(heights.map(String.init).joined(separator: ","))")
                self.onHighResCheck?()
                return
            }
        }
    }

    private func observe(item: AVPlayerItem) {
        removeItemObservers()
        hasPlayed = false
        statusObservation = item.observe(\.status) { [weak self] item, _ in
            guard item.status == .failed else { return }
            let text = item.error.map(Self.describe) ?? "unknown"
            Task { @MainActor [weak self] in self?.failed("item: \(text)") }
        }
        func add(_ name: Notification.Name, _ action: @escaping @MainActor (NativePlayer, Notification) -> Void) {
            itemObservers.append(NotificationCenter.default.addObserver(forName: name, object: item, queue: .main) { [weak self] note in
                MainActor.assumeIsolated {
                    if let self { action(self, note) }
                }
            })
        }
        add(.AVPlayerItemDidPlayToEndTime) { player, _ in player.ended() }
        add(.AVPlayerItemFailedToPlayToEndTime) { player, note in
            let error = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
            player.failed("play-to-end: \(error.map(Self.describe) ?? "unknown")")
        }
        add(.AVPlayerItemPlaybackStalled) { player, _ in
            player.log("stalled", level: "warn")
        }
        add(.AVPlayerItemTimeJumped) { player, _ in
            player.publish()
        }
    }

    private func removeItemObservers() {
        statusObservation = nil
        itemObservers.forEach(NotificationCenter.default.removeObserver)
        itemObservers.removeAll()
    }

    private func removePlayerObservers() {
        if let timeObserver { player?.removeTimeObserver(timeObserver) }
        timeObserver = nil
        if let uiObserver { player?.removeTimeObserver(uiObserver) }
        uiObserver = nil
        controlObservation = nil
        externalObservation = nil
    }

    private func observe(player: AVPlayer) {
        externalObservation = player.observe(\.isExternalPlaybackActive, options: [.new]) { [weak self] _, _ in
            Task { @MainActor [weak self] in self?.externalPlaybackChanged() }
        }
        controlObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
            Task { @MainActor [weak self] in self?.controlChanged() }
        }
        timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 1, preferredTimescale: 2),
                                                      queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.publish()
                self.updatePower()
                if self.uiObserver == nil { self.refreshModel() }
                self.updateObserverRate()
            }
        }
        updateObserverRate()
    }

    /// Four updates a second only while something on screen moves with them: the controls, automatic
    /// captions, or the bar under a short inline video. Otherwise one a second will do.
    private func updateObserverRate() {
        guard isActive, let player, let model else { return }
        let isOnScreen = UIApplication.shared.applicationState != .background && !model.isPiP && !model.isCard
        let isFast = isOnScreen && (model.controlsVisible || model.scrubTime != nil || !model.cues.isEmpty
                                    || (!model.isFullscreen && model.duration < 600))
        if isFast, uiObserver == nil {
            uiObserver = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.25, preferredTimescale: 600),
                                                        queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.refreshModel() }
            }
        } else if !isFast, let uiObserver {
            player.removeTimeObserver(uiObserver)
            self.uiObserver = nil
        }
    }

    private func catchUpModel() {
        refreshModel()
        updateObserverRate()
    }

    private func observeSystem() {
        let center = NotificationCenter.default
        func add(_ name: Notification.Name, object: Any?, _ action: @escaping @MainActor (NativePlayer, Notification) -> Void) {
            observers.append(center.addObserver(forName: name, object: object, queue: .main) { [weak self] note in
                MainActor.assumeIsolated {
                    if let self { action(self, note) }
                }
            })
        }
        add(UIApplication.willEnterForegroundNotification, object: nil) { player, _ in
            guard let surface = player.surface, let avPlayer = player.player else { return }
            surface.playerLayer.player = avPlayer
            // Coming back to the app ends Picture in Picture.
            surface.stopPiP()
            player.refreshModel()
        }
        add(UIApplication.didBecomeActiveNotification, object: nil) { player, _ in
            player.noteUsage()
            player.updatePower()
            player.catchUpModel()
        }
        add(AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance()) { player, note in
            player.interrupted(note)
        }
        add(AVAudioSession.routeChangeNotification, object: AVAudioSession.sharedInstance()) { player, note in
            player.routeChanged(note)
        }
    }

    private func watchFirstFrame(serial: Int) {
        Task { [weak self] in
            let since = Date()
            while Date().timeIntervalSince(since) < 15 {
                try? await Task.sleep(for: .milliseconds(30))
                guard let self, serial == self.serial, let surface = self.surface,
                      let player = self.player else { return }
                if surface.playerLayer.isReadyForDisplay {
                    let size = player.currentItem?.presentationSize ?? .zero
                    self.log("first frame \(String(format: "%.2f", Date().timeIntervalSince(self.steps.since)))s after tap " +
                             "size=\(Int(size.width))x\(Int(size.height)) \(self.stepsText)")
                    self.showPicture()
                    return
                }
                // The controls are under what stands in for the picture.
                if Date().timeIntervalSince(since) > 2 { self.showPicture() }
            }
            guard let self, serial == self.serial, self.isActive else { return }
            self.log("no first frame after 15 s", level: "warn")
        }
    }

    private func showPicture() {
        guard !hasPicture else { return }
        hasPicture = true
        onPicture?()
    }

    // MARK: Events

    private var position: Double {
        if let swapTime { return swapTime }
        let seconds = player?.currentTime().seconds ?? 0
        return seconds.isFinite ? max(0, seconds) : 0
    }

    private var duration: Double {
        let seconds = player?.currentItem?.duration.seconds ?? 0
        return seconds.isFinite ? max(0, seconds) : 0
    }

    /// WebKit can replace the lock screen's text when its page loads another video, so it is written again
    /// every so often. Off screen the page sleeps, and that is rarely needed.
    private func publish(force: Bool = false) {
        guard isActive, let player, let source else { return }
        let playing = player.timeControlStatus != .paused
        let away = UIApplication.shared.applicationState == .background
        sampleHistory()
        if history?.isDue() == true { reportHistory() }
        nowPlaying.publish(NowPlayingEntry(videoId: source.videoId, title: source.title, artist: source.channel,
                                           duration: duration, elapsed: position,
                                           rate: playing ? Double(player.rate) : 0,
                                           defaultRate: Double(player.defaultRate)),
                           from: .native, interval: force ? 0 : away ? 30 : 5)
        // The page can reset the session long after a swap. A paused player leaves it alone,
        // so another app's audio isn't interrupted.
        if playing, away,
           !PlaybackAudioSession.categoryIsExclusive,
           Date().timeIntervalSince(reclaimedAt) > 5 {
            reclaimLockScreen("session lost")
        }
    }

    /// A mixable session can't own the lock screen, and WebKit can reset ours while the page
    /// loads another video. Audio carries on, so nothing else shows it.
    private func reclaimLockScreen(_ stage: String) {
        guard isActive, let player else { return }
        reclaimedAt = Date()
        // Logged before acting, to show whether the session had been lost.
        log("lock screen reclaim (\(stage)): \(PlaybackAudioSession.statusText())")
        if player.timeControlStatus != .paused, !PlaybackAudioSession.activateExclusive() {
            log("audio session not exclusive: \(PlaybackAudioSession.lastErrorDescription ?? "-")", level: "warn")
        }
        nowPlaying.reclaim()
    }

    private func refreshModel() {
        guard isActive, let player, let model else { return }
        if seekTarget == nil { model.time = position }
        if model.duration != duration { model.duration = duration }
        let ranges = player.currentItem?.loadedTimeRanges.map(\.timeRangeValue) ?? []
        let buffered = ranges.map { $0.end.seconds }.filter(\.isFinite).max() ?? 0
        if model.buffered != buffered { model.buffered = buffered }
        let size = player.currentItem?.presentationSize ?? .zero
        // 1440p and 2160p go by their label: a wide film has fewer lines.
        let height = isHighRes && model.quality > 0 ? model.quality : Int(min(size.width, size.height))
        if model.playingHeight != height { model.playingHeight = height }
        if !model.cues.isEmpty {
            // Two lines at most, as YouTube rolls them.
            let now = model.time
            let text = model.cues.filter { $0.start <= now && now < $0.end }.suffix(2)
                .map(\.text).joined(separator: "\n")
            if model.captionText != text { model.captionText = text }
        }
    }

    private func controlChanged() {
        guard let player else { return }
        let paused = player.timeControlStatus == .paused
        if paused {
            pausedAt = Date()
        } else {
            hasEnded = false
            cancelUpNext()
        }
        model?.isPlaying = !paused
        model?.isBuffering = player.timeControlStatus == .waitingToPlayAtSpecifiedRate
        model?.hasEnded = hasEnded
        if paused {
            if !hasEnded { model?.showControls() }
        } else {
            model?.scheduleHide()
        }
        noteWait()
        if player.timeControlStatus == .playing {
            setBufferGoal()
            if usage == nil { noteUsage() }
        }
        publish()
        // iOS may suspend the app now, and with it the server the stream comes from.
        if paused, isHighRes, !hasEnded, UIApplication.shared.applicationState == .background {
            endHighRes("paused in background")
        }
        // Dragging the scrubber pauses too.
        if paused, model?.scrubTime == nil { reportHistory() }
    }

    // MARK: Buffering

    /// How far ahead YouTube's own stream is loaded once it plays. Until then, and where data costs
    /// something, iOS decides, so a start isn't held up. The 1440p/2160p stream has its own goal.
    private func setBufferGoal() {
        guard hasStream, !isHighRes, let player, let item = player.currentItem,
              player.timeControlStatus == .playing || item.preferredForwardBufferDuration > 0 else { return }
        let goal: Double = diagnostics.network.state.isGenerous ? 60 : 0
        guard item.preferredForwardBufferDuration != goal else { return }
        item.preferredForwardBufferDuration = goal
        log("buffer goal \(goal == 0 ? "automatic" : "\(Int(goal))s")")
    }

    /// Seconds loaded from the playhead on.
    private var bufferedAhead: Double {
        let now = position
        let range = player?.currentItem?.loadedTimeRanges.map(\.timeRangeValue)
            .first { $0.start.seconds <= now + 0.5 && $0.end.seconds >= now }
        return range.map { max(0, $0.end.seconds - now) } ?? 0
    }

    var isWaiting: Bool { player?.timeControlStatus == .waitingToPlayAtSpecifiedRate }
    var isPlaying: Bool { isActive && !hasEnded && player.map { $0.timeControlStatus != .paused } == true }
    /// Since the last seek, or the last change of stream.
    var sinceSeek: Double { seekTarget != nil ? 0 : Date().timeIntervalSince(seekedAt) }
    var isWellBuffered: Bool { bufferedAhead >= 20 }

    private func noteWait() {
        guard let player else { return }
        if player.timeControlStatus == .playing { hasPlayed = true }
        guard player.timeControlStatus == .waitingToPlayAtSpecifiedRate else {
            return endWait(gaveUp: player.timeControlStatus == .paused)
        }
        guard wait == nil else { return }
        func known(_ value: Double?) -> Double? { value.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } }
        let access = player.currentItem?.accessLog()?.events.last
        let network = diagnostics.network.state
        wait = .init(date: Date(), kind: !hasPlayed ? .start : sinceSeek < 3 ? .seek : .stall, isHighRes: isHighRes,
                     picked: model?.quality ?? 0, height: model?.playingHeight ?? 0, speed: Double(player.defaultRate),
                     network: network.kind, lowData: network.lowData,
                     isAway: UIApplication.shared.applicationState == .background,
                     reason: Self.short(player.reasonForWaitingToPlay), ahead: bufferedAhead,
                     disk: isHighRes ? highResAhead?() : nil, observed: known(access?.observedBitrate),
                     indicated: known(access?.indicatedBitrate), duration: 0, gaveUp: false)
    }

    private func endWait(gaveUp: Bool) {
        guard var entry = wait else { return }
        wait = nil
        entry.duration = Date().timeIntervalSince(entry.date)
        entry.gaveUp = gaveUp
        guard entry.isWorthKeeping else { return }
        diagnostics.stallLog.add(entry)
        log("waited: \(entry.line)", level: entry.kind == .stall ? "warn" : "info")
    }

    private static func short(_ reason: AVPlayer.WaitingReason?) -> String {
        switch reason {
        case .toMinimizeStalls: return "min-stalls"
        case .evaluatingBufferingRate: return "evaluating"
        case .noItemToPlay: return "no-item"
        default: return reason?.rawValue ?? "-"
        }
    }

    // MARK: YouTube's history

    private func sampleHistory() {
        guard let player else { return }
        history?.sample(position: position, rate: Double(player.rate > 0 ? player.rate : player.defaultRate),
                        playing: player.timeControlStatus != .paused)
    }

    /// The signed-in page tells YouTube what was watched. While the page sleeps behind a locked
    /// screen the call waits, and goes through on return.
    private func reportHistory(final: Bool = false) {
        sampleHistory()
        guard let current = history, current.videoId.isYouTubeVideoID, let taken = history?.take() else { return }
        let state = hasEnded ? "ended" : player?.timeControlStatus == .paused ? "paused" : "playing"
        let details = current.script(taken.stretches, elapsed: taken.elapsed, state: state, final: final)
        page("report('\(current.videoId)',\(details))") { [weak self] result in
            guard let self, result as? Bool != true else { return }
            if self.history?.playbackId == current.playbackId {
                self.history?.putBack(taken.stretches)
            } else {
                self.log("history: not reported, the page had nothing about the video", level: "warn")
            }
        }
    }

    private func ended() {
        guard isActive, let source else { return }
        if model?.loops == true {
            seek(to: 0) { [weak self] in self?.player?.play() }
            return
        }
        hasEnded = true
        model?.hasEnded = true
        model?.showControls()
        log("ended")
        logPlayback()
        publish()
        reportHistory()
        let endedSerial = serial
        onEnded?(PlayerEvent(dictionary: [
            "event": "ended", "videoId": source.videoId, "title": source.title,
            "channel": source.channel, "duration": duration, "currentTime": duration
        ]))
        // The queue may have taken over, which ends native.
        if isActive, serial == endedSerial, model?.autoplay == true { startUpNext() }
    }

    // MARK: Power use

    private var place: String {
        if model?.isPiP == true { return "pip" }
        if player?.isExternalPlaybackActive == true { return "airplay" }
        if UIApplication.shared.applicationState == .background { return "away" }
        if model?.isCard == true { return "card" }
        return fullscreen != nil ? "full" : "inline"
    }

    private var loadedBytes: Int64 {
        player?.currentItem?.accessLog()?.events.reduce(0) { $0 + max(0, $1.numberOfBytesTransferred) } ?? 0
    }

    /// One line for each stretch in one place, to compare what they cost. `ending` when the item goes.
    private func noteUsage(ending: Bool = false) {
        guard isActive, let player else { return }
        let place = place
        let item = player.currentItem.map(ObjectIdentifier.init)
        let bytes = loadedBytes
        if let usage {
            guard ending || usage.place != place || usage.item != item else { return }
            let seconds = Date().timeIntervalSince(usage.since)
            if seconds >= 5, usage.item == item {
                let level = UIDevice.current.batteryLevel
                log("usage \(usage.place) \(Int(seconds))s loaded=\(String(format: "%.1f", Double(max(0, bytes - usage.bytes)) / 1_048_576))MB " +
                    "stream=\(isHighRes ? "page" : "hls") height=\(model?.playingHeight ?? 0) speed=\(player.defaultRate) " +
                    "lowPower=\(ProcessInfo.processInfo.isLowPowerModeEnabled ? 1 : 0) thermal=\(NativeHighResPlayback.thermal) " +
                    "battery=\(level < 0 ? "-" : "\(Int((level * 100).rounded()))%")" +
                    (UIDevice.current.batteryState == .unplugged ? "" : " charging"))
            }
        }
        usage = ending ? nil : (place, Date(), item, bytes)
    }

    /// The codec that really plays, a little after the start or a change of stream.
    private func logFormat(_ item: AVPlayerItem) {
        Task { [weak self, weak item] in
            try? await Task.sleep(for: .seconds(5))
            guard let track = item?.tracks.first(where: { $0.assetTrack?.mediaType == .video }), let asset = track.assetTrack,
                  let format = (try? await asset.load(.formatDescriptions))?.first,
                  let self, let item, self.player?.currentItem === item else { return }
            let size = CMVideoFormatDescriptionGetDimensions(format)
            let depth = CMFormatDescriptionGetExtension(format, extensionKey: kCMFormatDescriptionExtension_BitsPerComponent) as? Int
            self.log("format codec=\(Self.fourCC(CMFormatDescriptionGetMediaSubType(format))) \(size.width)x\(size.height) " +
                     "bits=\(depth.map(String.init) ?? "-") fps=\(String(format: "%.0f", track.currentVideoFrameRate))")
        }
    }

    private static func fourCC(_ code: FourCharCode) -> String {
        String(decoding: [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: code >> $0) }, as: UTF8.self)
    }

    /// How smoothly the video played: AVPlayer's own counts, added up over its quality changes.
    private func logPlayback() {
        noteUsage(ending: true)
        guard hasStream, let item = player?.currentItem, let events = item.accessLog()?.events else { return }
        log("playback size=\(Int(item.presentationSize.width))x\(Int(item.presentationSize.height)) " +
            "dropped=\(events.reduce(0) { $0 + max(0, $1.numberOfDroppedVideoFrames) }) " +
            "stalls=\(events.reduce(0) { $0 + max(0, $1.numberOfStalls) }) ahead=\(Int(bufferedAhead))s " +
            "observed=\(Self.mbps(events.last?.observedBitrate)) needed=\(Self.mbps(events.last?.indicatedBitrate)) Mbps " +
            "voice=\(VoiceBoost.report(item.audioMix))")
    }

    private static func mbps(_ value: Double?) -> String {
        value.flatMap { $0.isFinite && $0 > 0 ? String(format: "%.1f", $0 / 1_000_000) : nil } ?? "-"
    }

    // MARK: 1440p and 2160p from the page's own data (NativeHighResPlayback)

    private enum Move: Equatable {
        case highRes(URL)
        case normal(reason: String, failed: Bool)
        /// The normal stream afresh, for what it loaded under a limit.
        case refresh
        /// From the page's data to YouTube's stream, once that is there.
        case back
        /// Both ways are the same kind of move, whatever the reason.
        func isSameWay(as other: Move) -> Bool {
            switch (self, other) {
            case let (.highRes(a), .highRes(b)): return a == b
            case (.normal, .normal), (.refresh, .refresh), (.back, .back): return true
            default: return false
            }
        }
    }

    /// Where the player is, or is seeking to.
    var playhead: Double { seekTarget ?? position }
    var isHighRes: Bool { normalStream != nil || isStandIn }
    var currentRate: Double { Double(player?.rate ?? 1) }
    var streamURL: URL? { (player?.currentItem?.asset as? AVURLAsset)?.url }

    /// Why 1440p/2160p can't play now: its stream has neither of these, and a TV can't reach it.
    var highResBlock: String? {
        if !hasTracks { return "loading" }
        if let caption = model?.caption, caption < captionOptions.count { return "captions" }
        if let track = model?.audioTrack, track != firstAudio { return "audio track" }
        if player?.isExternalPlaybackActive == true { return "AirPlay" }
        return powerBlock
    }

    /// The part of `highResBlock` that is about power.
    var powerBlock: String? { power.block?.text }

    var playbackText: String {
        guard let player, let item = player.currentItem else { return "no player" }
        let event = item.accessLog()?.events.last
        let rate = item.tracks.map { Double($0.currentVideoFrameRate) }.max() ?? 0
        return "t=\(Int(position)) size=\(Int(item.presentationSize.width))x\(Int(item.presentationSize.height)) " +
            "fps=\(String(format: "%.1f", rate)) dropped=\(event?.numberOfDroppedVideoFrames ?? 0) " +
            "stalls=\(event?.numberOfStalls ?? 0) state=\(player.timeControlStatus.rawValue)"
    }

    func startHighRes(_ url: URL) {
        // Asked again every second.
        guard isActive, hasStream, !isHighRes, move != .refresh else { return }
        begin(.highRes(url))
    }

    func endHighRes(_ reason: String, failed: Bool = false) {
        guard normalStream != nil else { return }
        begin(.normal(reason: reason, failed: failed))
    }

    /// From the page's data to YouTube's stream, if that can be done unheard.
    func returnToNormal() {
        guard isStandIn, normalStream != nil, move == nil, seekTarget == nil else { return }
        begin(.back)
    }

    /// Off screen, with YouTube's stream refused, and nothing left of the page's data.
    func standInRanDry() {
        guard isStandIn, normalStream == nil else { return }
        log("the page's data ran out off screen", level: "warn")
        passOver()
    }

    func standInFailed(_ reason: String) {
        guard isStandIn else { return }
        if normalStream != nil { return endHighRes(reason, failed: false) }
        fail("The video stream stopped working.", detail: reason)
    }

    /// Nothing can play this video with the phone locked. True if another one starts instead.
    @discardableResult
    private func passOver() -> Bool {
        guard let videoId, UIApplication.shared.applicationState == .background, onBlockedAway?(videoId) == true else { return false }
        passedOver += 1
        return true
    }

    /// Gives up a move to 1440p/2160p that hasn't happened yet.
    func cancelHighResStart() {
        guard case .highRes = move else { return }
        endMove()
    }

    private func endMove() {
        moveTask?.cancel()
        moveTask = nil
        move = nil
        surface?.discardPrepared()
    }

    private func forgetHighRes(_ reason: String = "video closed", failed: Bool = false) {
        endMove()
        swapTime = nil
        normalStream = nil
        isStandIn = false
        onHighResEnd?(reason, failed)
    }

    private func begin(_ next: Move) {
        if let move, move.isSameWay(as: next) { return }
        endMove()
        move = next
        runMove(after: 0)
    }

    /// The user moved the video under a running switch, so it starts over.
    private func restartMove() {
        guard move != nil else { return }
        moveTask?.cancel()
        surface?.discardPrepared()
        runMove(after: 0.4)
    }

    private func runMove(after delay: Double) {
        let serial = serial
        moveTask = Task { [weak self] in
            if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
            for attempt in 1...4 {
                // A drag of the scrubber pauses, and seeks when it ends.
                while let self, !Task.isCancelled, self.model?.scrubTime != nil || self.seekTarget != nil {
                    try? await Task.sleep(for: .milliseconds(100))
                }
                guard !Task.isCancelled, let self, serial == self.serial, let move = self.move,
                      let player = self.player, let item = self.item(for: move) else { return }
                // Optional: what plays now is fine.
                var isUp = move == .refresh || move == .back
                if case .highRes = move { isUp = true }
                // Paused or run dry, there is no sound to keep going.
                let isDry = self.isWaiting && self.wait.map { Date().timeIntervalSince($0.date) >= 1.5 } == true
                if move == .refresh || move == .back, player.timeControlStatus != .playing {
                    // Never at the cost of a break. The next second of playback asks again.
                    self.endMove()
                    return
                }
                if player.timeControlStatus == .paused || (!isUp && (attempt == 3 || isDry)) {
                    self.swap(to: item, move: move)
                    return
                }
                do {
                    let result = try await SeamlessSwitch.run(from: player, to: item, limit: isUp ? 12 : 9, prepare: { [weak self] in
                        self?.surface?.prepare($0)
                    }, reveal: { [weak self] in
                        await self?.surface?.waitForPrepared()
                    })
                    guard serial == self.serial, self.player === player else {
                        result.player.pause()
                        return
                    }
                    self.adopt(result.player, item: item, move: move)
                    self.log("\(Self.label(move)) stream at \(Int(self.position))s without a break: " +
                             "offset=\(Int(result.offset.rounded()))ms took=\(String(format: "%.1f", result.seconds))s")
                    return
                } catch {
                    self.surface?.discardPrepared()
                    guard !Task.isCancelled else { return }
                    self.log("switch to \(Self.label(move)) try \(attempt): \(error)", level: "warn")
                    if move == .refresh, attempt == 2 {
                        self.soft = nil
                        self.endMove()
                        return
                    }
                    if move == .back, attempt == 2 {
                        self.endMove()
                        self.onReturnFailed?()
                        return
                    }
                    if isUp, attempt == 3 {
                        self.forgetHighRes("couldn't switch over", failed: true)
                        return
                    }
                    try? await Task.sleep(for: .milliseconds(300))
                }
            }
        }
    }

    private static func label(_ move: Move) -> String {
        switch move {
        case .highRes: return "high-res"
        case .normal: return "normal"
        case .refresh: return "sharp"
        case .back: return "YouTube's"
        }
    }

    private func item(for move: Move) -> AVPlayerItem? {
        switch move {
        case let .highRes(url):
            let item = makeItem(url)
            // The page is only so far ahead.
            item.preferredForwardBufferDuration = 20
            return item
        case .normal, .back:
            guard let normalStream else { return nil }
            let item = makeItem(normalStream)
            item.preferredMaximumResolution = ceiling
            return item
        case .refresh:
            guard normalStream == nil, let streamURL else { return nil }
            let item = makeItem(streamURL)
            item.preferredMaximumResolution = ceiling
            return item
        }
    }

    /// The limit of the normal stream: the picked one, or the one of `power` if that is lower. Zero is none.
    private var ceiling: CGSize {
        let qualities = model?.qualities ?? []
        let picked = qualities.first { $0.height == model?.quality }
        guard let limit = power.height, limit < picked?.height ?? .max else { return picked?.size ?? .zero }
        // Before the list is there: a square that a 16:9 video of that height fits in, either way up.
        guard !qualities.isEmpty else {
            let side = (Double(limit) * 16 / 9).rounded(.up)
            return CGSize(width: side, height: side)
        }
        return (qualities.first { $0.height <= limit } ?? qualities.last)?.size ?? .zero
    }

    private func applyCeiling() {
        guard !isHighRes, let item = player?.currentItem, item.preferredMaximumResolution != ceiling else { return }
        item.preferredMaximumResolution = ceiling
    }

    // MARK: Less picture where it isn't worth its power (PlaybackPowerPolicy)

    private func updatePower() {
        guard isActive, let player else { return }
        let place: PlaybackPowerPolicy.Place
        switch self.place {
        case "away": place = .hidden
        case "card": place = .card
        case "pip": place = .pip
        default: place = .shown
        }
        let was = power
        let heat = ProcessInfo.processInfo.thermalState
        let changed = power.update(place: place, isLowPower: ProcessInfo.processInfo.isLowPowerModeEnabled,
                                   isHot: heat == .serious || heat == .critical, isPicked: isHandPicked)
        if changed {
            log("power limit: height=\(power.height.map(String.init) ?? "-") above1080=\(power.block?.text ?? "allowed") " +
                "at=\(Int(position))s ahead=\(Int(bufferedAhead))s loaded=\(String(format: "%.1f", Double(loadedBytes) / 1_048_576))MB")
            applyCeiling()
            if power.height != was.height, !isHighRes { noteSoft() }
            if powerBlock != nil, !isStandIn {
                cancelHighResStart()
                endHighRes(powerBlock ?? "")
            } else if was.block != nil {
                onHighResCheck?()
            }
        }
        guard let soft, power.height == nil, place == .shown, !isHighRes, move == nil,
              player.timeControlStatus == .playing, seekTarget == nil else { return }
        switch soft.step(at: position) {
        case .wait: break
        case .forget: self.soft = nil
        case .refresh:
            // Another audio track would jump back to the first for a moment.
            if let track = model?.audioTrack, track != firstAudio { self.soft = nil } else { begin(.refresh) }
        }
    }

    /// Remembers what is loaded under a limit, unless the pick or the video is no better anyway.
    private func noteSoft() {
        let loaded = position + bufferedAhead
        guard let limit = power.height else {
            soft?.lifted(loadedTo: loaded)
            return
        }
        let best = model?.qualities.first?.height ?? .max
        let picked = model.map { $0.quality > 0 ? $0.quality : .max } ?? .max
        guard min(best, picked) > limit else { return }
        if soft == nil { soft = SoftStretch(from: loaded) } else { soft?.limited() }
    }

    /// Says once why the picked 1440p/2160p doesn't play.
    func tellPowerBlock() {
        guard let block = power.block, block == .heat || block == .lowPower, !toldBlocks.contains(block) else { return }
        toldBlocks.append(block)
        showMessage("Playing in up to 1080p " + (block == .heat ? "while the phone is hot." : "in Low Power Mode.") +
                    " Pick a quality to change that.")
    }

    /// The second player takes over; both are at the same place.
    private func adopt(_ new: AVPlayer, item: AVPlayerItem, move: Move) {
        guard let old = player else { return }
        logPlayback()
        let oldStream = (old.currentItem?.asset as? AVURLAsset)?.url
        removePlayerObservers()
        player = new
        observe(item: item)
        observe(player: new)
        new.appliesMediaSelectionCriteriaAutomatically = false
        surface?.adopt(new)
        old.pause()
        old.replaceCurrentItem(with: nil)
        finish(move, item: item, oldStream: oldStream)
        controlChanged()
    }

    private func finish(_ done: Move, item: AVPlayerItem, oldStream: URL?) {
        move = nil
        moveTask = nil
        switch done {
        case .highRes:
            normalStream = oldStream
            soft = nil
            logFormat(item)
            noteUsage()
            onHighResCheck?()
        case let .normal(reason, failed):
            normalStream = nil
            isStandIn = false
            soft = power.height == nil ? nil : SoftStretch(from: position)
            loadTracks(item: item)
            onHighResEnd?(reason, failed)
        case .back:
            finish(.normal(reason: "YouTube's stream is there", failed: false), item: item, oldStream: oldStream)
        case .refresh:
            soft = nil
            loadTracks(item: item)
        }
    }

    /// Replaces the stream in the same player: a break in the sound, so only when paused or broken.
    private func swap(to item: AVPlayerItem, move done: Move) {
        guard let player else { return }
        logPlayback()
        let time = playhead
        let playing = player.timeControlStatus != .paused
        let away = UIApplication.shared.applicationState == .background
        let startedAt = Date()
        let oldStream = (player.currentItem?.asset as? AVURLAsset)?.url
        surface?.discardPrepared()
        if away, loadTask == nil { holdInBackground() }
        swapTime = time
        seekTarget = nil
        seekedAt = Date()
        observe(item: item)
        player.replaceCurrentItem(with: item)
        player.seek(to: CMTime(seconds: time, preferredTimescale: 600),
                    toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.player?.currentItem === item else { return }
                self.swapTime = nil
                if away, self.loadTask == nil { self.releaseBackground() }
                self.log("\(Self.label(done)) stream at \(Int(time))s after \(String(format: "%.2f", Date().timeIntervalSince(startedAt)))s, " +
                         "playing=\(playing ? 1 : 0)")
            }
        }
        if playing { player.play() }
        finish(done, item: item, oldStream: oldStream)
    }

    private func externalPlaybackChanged() {
        if player?.isExternalPlaybackActive == true {
            cancelHighResStart()
            endHighRes("AirPlay")
        } else {
            onHighResCheck?()
        }
    }

    private func startUpNext() {
        let serial = serial
        countdownTask?.cancel()
        countdownTask = Task { [weak self] in
            for seconds in stride(from: 5, to: 0, by: -1) {
                self?.model?.countdown = seconds
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self, serial == self.serial, self.hasEnded else { return }
            }
            self?.model?.countdown = nil
            self?.onNext?()
        }
    }

    private func failed(_ detail: String) {
        guard isActive else { return }
        if normalStream != nil {
            // The sound is gone already, so the quickest way back.
            let move = Move.normal(reason: detail + (player?.currentItem.map(Self.streamError) ?? ""), failed: true)
            guard let item = item(for: move) else { return }
            endMove()
            // A failed item can already have lost its position, and paused itself.
            let playing = player?.timeControlStatus != .paused || Date().timeIntervalSince(pausedAt) < 1.5
            if seekTarget == nil, position == 0, let time = model?.time { seekTarget = time }
            swap(to: item, move: move)
            if playing { player?.play() }
            return
        }
        fail("The video stream stopped working.", detail: detail + (player?.currentItem.map(Self.streamError) ?? ""))
    }

    private func interrupted(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw), let player else { return }
        switch type {
        case .began:
            // AVPlayer may already have paused by the time this arrives.
            resumeAfterInterruption = player.timeControlStatus != .paused
                || Date().timeIntervalSince(pausedAt) < 1.5
            log("interruption began, wasPlaying=\(resumeAfterInterruption ? 1 : 0)")
        case .ended:
            let options = AVAudioSession.InterruptionOptions(
                rawValue: note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
            let resume = resumeAfterInterruption && options.contains(.shouldResume)
            resumeAfterInterruption = false
            log("interruption ended, resume=\(resume ? 1 : 0)")
            guard resume else { return }
            PlaybackAudioSession.activateExclusive()
            player.play()
        @unknown default:
            break
        }
    }

    private func routeChanged(_ note: Notification) {
        let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt ?? 0
        guard AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable else { return }
        resumeAfterInterruption = false
        player?.pause()
        log("output lost, paused")
    }

    /// A video player still attached to its view is paused by iOS on lock, so it is detached
    /// until the app returns. Picture in Picture needs it attached.
    @objc private func appDidEnterBackground() {
        // 1440p/2160p plays on from what is loaded; NativeHighResPlayback goes back in time. Paused, iOS
        // may suspend the app and close the server.
        cancelHighResStart()
        if move == .refresh || move == .back { endMove() }
        surface?.discardPrepared()
        if isHighRes, player?.timeControlStatus == .paused { endHighRes("left the app paused") }
        // Web video isn't started unseen, so it is ready and paused on return.
        failure?.playing = false
        if loadTask != nil, !isActive {
            // iOS pauses the web video now; native starts when its stream is there.
            holdInBackground()
            holdForLoading()
            return
        }
        if isActive { reportHistory() }
        guard isActive, let surface, !surface.isPiPActive, player?.isExternalPlaybackActive != true else { return }
        surface.playerLayer.player = nil
        log("entered background, player detached")
        noteUsage()
        updatePower()
        updateObserverRate()
        publish(force: true)
    }

    // MARK: Exit

    private func stopLoading() {
        serial += 1
        loadTask?.cancel()
        loadTask = nil
        deadlineTask?.cancel()
        pageHeld = false
        retrying = nil
        source = nil
        onStandInCancelled?()
        releaseBackground()
    }

    private func cancelLoading(reason: String) {
        stopLoading()
        page("setState('idle')")
        log("request cancelled (\(reason))")
    }

    /// Ends native mode, or drops a request that is still loading.
    func exit(reason: String, resume: Resume) {
        guard isActive else {
            if loadTask != nil { cancelLoading(reason: reason) }
            return
        }
        guard let source, let player else { return }
        defer { forgetHighRes() }
        pickedAudio = nil
        offersTask?.cancel()
        reportHistory(final: true)
        noteUsage(ending: true)
        history = nil
        serial += 1
        isActive = false
        let time = resume == .fromStart ? 0 : position
        let playing = resume == .fromStart || (!hasEnded && player.timeControlStatus != .paused)
        let rate = player.defaultRate
        log("exit (\(reason)) at \(Int(position))s")
        if !hasEnded { logPlayback() }
        endWait(gaveUp: true)
        let cardLost = model?.isCard == true && reason == "failed"

        player.pause()
        removePlayerObservers()
        countdownTask?.cancel()
        detailsTask?.cancel()
        tracksTask?.cancel()
        likeTask?.cancel()
        stopCues()
        autoCaption = nil
        hasTracks = false
        captionGroup = nil
        captionOptions = []
        audioGroup = nil
        audioOptions = []
        seekTarget = nil
        loadTask?.cancel()
        loadTask = nil
        deadlineTask?.cancel()
        hasStream = false
        releaseBackground()
        removeItemObservers()
        observers.forEach(NotificationCenter.default.removeObserver)
        observers.removeAll()
        sheet?.dismiss(animated: false)
        surface?.tearDown()
        overlay?.willMove(toParent: nil)
        overlay?.view.removeFromSuperview()
        overlay?.removeFromParent()
        container?.removeFromSuperview()
        fullscreen?.dismiss(animated: false)
        fullscreen = nil
        container = nil
        overlay = nil
        surface = nil
        model = nil
        self.player = nil
        self.source = nil
        nowPlaying.detach(.native)

        let away = UIApplication.shared.applicationState == .background
        // The session goes back before the web video is asked to play.
        if away, resume != .held {
            PlaybackAudioSession.returnToMixableActive()
            onBackgroundExit?()
        } else {
            PlaybackAudioSession.restoreForeground()
        }
        switch resume {
        case .current, .fromStart:
            page("restore('\(source.videoId)',\(time),\(playing),\(rate))")
        case .none:
            page("setState('idle')")
        case .held:
            holdPage()
        }
        if cardLost { onCardLost?() }
    }

    // MARK: Lock screen

    func remotePlay() {
        guard isActive, let player else { return }
        if hasEnded || (duration > 0 && position >= duration - 0.5) {
            hasEnded = false
            model?.hasEnded = false
            cancelUpNext()
            seekedAt = Date()
            player.seek(to: .zero)
            restartMove()
        }
        PlaybackAudioSession.activateExclusive()
        player.play()
        publish()
    }

    func remotePause() {
        resumeAfterInterruption = false
        player?.pause()
        publish()
    }

    func remoteToggle() {
        if player?.timeControlStatus == .paused { remotePlay() } else { remotePause() }
    }

    func remoteSeek(to position: Double) {
        guard position.isFinite else { return }
        seek(to: position)
    }

    func remoteRestart() {
        hasEnded = false
        model?.hasEnded = false
        cancelUpNext()
        seekedAt = Date()
        player?.seek(to: .zero)
        restartMove()
        remotePlay()
    }

    /// Seconds into the video, for "previous".
    var currentPosition: Double { position }

    private func seek(to time: Double, then: (() -> Void)? = nil) {
        guard let player else { return }
        hasEnded = false
        model?.hasEnded = false
        cancelUpNext()
        let target = duration > 0 ? min(max(0, time), duration) : max(0, time)
        seekTarget = target
        seekedAt = Date()
        if power.height != nil {
            soft?.seeked(to: target)
        } else if soft != nil {
            let time = CMTime(seconds: target, preferredTimescale: 600)
            let isLoaded = player.currentItem?.loadedTimeRanges.contains { $0.timeRangeValue.containsTime(time) } == true
            if !isLoaded { soft = nil }
        }
        model?.time = target
        restartMove()
        player.seek(to: CMTime(seconds: target, preferredTimescale: 600),
                    toleranceBefore: CMTime(seconds: 0.25, preferredTimescale: 600),
                    toleranceAfter: CMTime(seconds: 0.25, preferredTimescale: 600)) { [weak self] finished in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if finished {
                    self.seekTarget = nil
                    self.seekedAt = Date()
                }
                self.publish()
                then?()
            }
        }
    }

    // MARK: Helpers

    private static func viewController(of view: UIView) -> UIViewController? {
        var responder: UIResponder? = view
        while let current = responder {
            if let controller = current as? UIViewController { return controller }
            responder = current.next
        }
        return view.window?.rootViewController
    }

    /// The status behind a stream failure, such as a 403 on the video itself. Never the
    /// event's address or comment.
    private nonisolated static func streamError(_ item: AVPlayerItem) -> String {
        guard let event = item.errorLog()?.events.last else { return "" }
        return " log=\(event.errorDomain)#\(event.errorStatusCode)"
    }

    private nonisolated static func describe(_ error: Error) -> String {
        let ns = error as NSError
        let text = ns.localizedDescription
            .replacingOccurrences(of: "https?://\\S+", with: "<url>", options: .regularExpression)
        return "\(ns.domain)#\(ns.code) \"\(text)\""
    }
}

// MARK: - Overlay controls

extension NativePlayer: NativePlayerControls {
    func togglePlay() {
        if hasEnded || player?.timeControlStatus == .paused { remotePlay() } else { remotePause() }
        model?.showControls()
    }

    func skip(by seconds: Double) {
        seek(to: (seekTarget ?? position) + seconds)
    }

    func beginScrub() {
        resumeAfterScrub = player?.timeControlStatus != .paused
        player?.pause()
        model?.scrubTime = model?.time
        model?.showControls()
    }

    func scrub(to time: Double) {
        model?.scrubTime = time
        model?.updatePreview(at: time)
    }

    /// Also used to jump to a chapter.
    func endScrub(at time: Double) {
        let resume = resumeAfterScrub
        resumeAfterScrub = false
        model?.scrubTime = nil
        model?.preview = nil
        seek(to: time) { [weak self] in
            if resume { self?.player?.play() }
        }
        model?.showControls()
    }

    func holdFast(_ held: Bool) {
        guard let player, let model, held != model.isFast else { return }
        if held {
            guard player.timeControlStatus != .paused else { return }
            player.rate = 2
            model.hideControls()
        } else if player.timeControlStatus != .paused {
            player.rate = player.defaultRate
        }
        model.isFast = held
    }

    func previousVideo() {
        onPrevious?(position)
        model?.showControls()
    }

    func nextVideo() {
        cancelUpNext()
        onNext?()
        model?.showControls()
    }

    func cancelUpNext() {
        countdownTask?.cancel()
        countdownTask = nil
        model?.countdown = nil
    }

    func minimise() {
        setFullscreen(false)
        onMinimise?()
    }

    func expandCard() { onCardExpand?() }

    func closeCard() { onCardClose?() }

    func setAlwaysNative(_ always: Bool) {
        UserDefaults.standard.set(always, forKey: NativeStartPolicy.settingKey)
        model?.alwaysNative = always
    }

    func togglePiP() {
        surface?.togglePiP()
    }

    func toggleFullscreen() {
        setFullscreen(fullscreen == nil)
    }

    func setFullscreen(_ enter: Bool) {
        guard isActive, let container, let overlay, let model else { return }
        if enter {
            guard fullscreen == nil, var top = pageParent else { return }
            while let presented = top.presentedViewController { top = presented }
            let screen = NativeFullscreenController()
            screen.onLayout = { [weak self] insets, landscape in
                guard let self, let model = self.model else { return }
                model.insets = insets
                model.isLandscape = landscape
                if !landscape { self.setZoomed(false) }
            }
            model.queuedNext = queuedNext?()
            refreshLike()
            fullscreen = screen
            move(overlay, container: container, to: screen, in: screen.view)
            container.frame = screen.view.bounds
            top.present(screen, animated: true)
        } else {
            guard let screen = fullscreen, let parent = pageParent, let webView = webViewProvider() else { return }
            fullscreen = nil
            move(overlay, container: container, to: parent, in: webView.scrollView)
            layoutContainer()
            screen.dismiss(animated: true)
        }
        model.isFullscreen = enter
        if !enter {
            model.isLandscape = false
            setZoomed(false)
        }
        model.showControls()
        noteUsage()
        log(enter ? "full screen" : "inline")
    }

    private func move(_ overlay: UIViewController, container: UIView, to parent: UIViewController, in view: UIView) {
        overlay.willMove(toParent: nil)
        // Out of the old hierarchy first: UIKit refuses a child whose view is still under another.
        container.removeFromSuperview()
        overlay.removeFromParent()
        parent.addChild(overlay)
        view.addSubview(container)
        overlay.didMove(toParent: parent)
    }

    func toggleCaptions() {
        selectCaption(model?.caption == nil ? preferredCaption() : nil)
        model?.showControls()
    }

    func selectCaption(_ index: Int?) {
        applyCaption(index)
        UserDefaults.standard.set(index != nil, forKey: NativePlayerModel.captionsOnKey)
        if let index, captionOptions.indices.contains(index),
           let language = captionOptions[index].extendedLanguageTag {
            UserDefaults.standard.set(language, forKey: NativePlayerModel.captionsLanguageKey)
        }
        blockChanged("Captions play in up to 1080p.")
    }

    /// Captions or another audio track were picked, which 1440p/2160p doesn't have, or put back.
    private func blockChanged(_ message: String) {
        if highResBlock != nil, isHighRes || move != nil {
            cancelHighResStart()
            endHighRes(highResBlock ?? "")
            showMessage(message)
        }
        onHighResCheck?()
    }

    func selectAudio(_ index: Int) {
        guard let group = audioGroup, audioOptions.indices.contains(index) else { return }
        if !isHighRes { player?.currentItem?.select(audioOptions[index], in: group) }
        model?.audioTrack = index
        pickedAudio = index
        blockChanged("This audio track plays in up to 1080p.")
    }

    func toggleAutoplay() {
        guard let model else { return }
        model.autoplay.toggle()
        UserDefaults.standard.set(model.autoplay, forKey: NativePlayerModel.autoplayKey)
        if !model.autoplay { cancelUpNext() }
        model.showControls()
    }

    func showSheet(_ kind: NativePlayerSheet) {
        guard let model, sheet == nil, var top = pageParent else { return }
        while let presented = top.presentedViewController { top = presented }
        // The card slides in and out by itself, so UIKit's own animations are off.
        let view = NativePlayerSheetView(sheet: kind, model: model, controls: self) { [weak self] in
            self?.sheet?.dismiss(animated: false)
            self?.sheet = nil
        }
        let controller = UIHostingController(rootView: view)
        controller.modalPresentationStyle = .overFullScreen
        controller.overrideUserInterfaceStyle = .dark
        controller.view.backgroundColor = .clear
        sheet = controller
        top.present(controller, animated: false)
        model.showControls()
    }

    func setSpeed(_ speed: Float) {
        guard let player else { return }
        player.defaultRate = speed
        if player.timeControlStatus != .paused { player.rate = speed }
        model?.speed = speed
        updateMix()
        publish()
    }

    /// 1440p and 2160p are picks of their own, remembered for later videos. The rest are a ceiling, so
    /// a weak connection can still go lower.
    func setQuality(_ height: Int) {
        guard let model else { return }
        pickHigher(false)
        isHandPicked = true
        model.savesData = false
        let isHigh = model.highQualities.contains(height)
        UserDefaults.standard.set(isHigh ? height : 0, forKey: NativePlayerModel.highQualityKey)
        model.quality = isHigh || model.qualities.contains { $0.height == height } ? height : 0
        log(isHigh ? "quality \(height)" : "quality ceiling \(model.quality)")
        updatePower()
        if isHigh {
            if let block = highResBlock, block != "loading" { showMessage("\(height)p isn\u{2019}t available with \(block).") }
        } else {
            cancelHighResStart()
            endHighRes("quality picked")
            if !isHighRes { player?.currentItem?.preferredMaximumResolution = ceiling }
        }
        onHighResPick?()
    }

    /// The best there is, up to 2160p, for this video and later ones. A video that stops at 1080p plays
    /// without a limit.
    func setHigherQuality() {
        guard let model else { return }
        pickHigher(true)
        isHandPicked = true
        model.savesData = false
        UserDefaults.standard.set(2160, forKey: NativePlayerModel.highQualityKey)
        log("quality higher")
        updatePower()
        if !isHighRes {
            model.quality = 0
            player?.currentItem?.preferredMaximumResolution = ceiling
        }
        if let best = model.highQualities.max(), let block = highResBlock, block != "loading" {
            showMessage("\(best)p isn\u{2019}t available with \(block).")
        }
        onHighResPick?()
    }

    /// Up to 480p, or the lowest this video has. For this video only.
    func setDataSaver() {
        guard let model else { return }
        let heights = model.qualities.map(\.height)
        guard let height = heights.filter({ $0 <= 480 }).max() ?? heights.min() else { return }
        setQuality(height)
        model.savesData = true
    }

    private func pickHigher(_ higher: Bool) {
        model?.picksHigher = higher
        UserDefaults.standard.set(higher, forKey: NativePlayerModel.higherKey)
    }

    /// 1440p/2160p didn't work for this video.
    func highResFailed(_ height: Int) {
        model?.quality = 0
        showMessage("\(height)p didn\u{2019}t work for this video. Playing in up to 1080p.")
    }

    /// The page can't load it fast enough, twice over.
    func highResTooSlow(_ height: Int) {
        model?.quality = 0
        showMessage("\(height)p isn\u{2019}t loading fast enough. Playing in up to 1080p.")
    }

    /// The remembered pick is on its way or playing.
    func showQuality(_ height: Int) { model?.quality = height }
    var highQualities: [Int] { model?.highQualities ?? [] }

    func setLoop(_ loop: Bool) {
        model?.loops = loop
        if loop { cancelUpNext() }
    }

    func setVoiceBoost(_ on: Bool) {
        UserDefaults.standard.set(on, forKey: NativePlayerModel.voiceBoostKey)
        model?.voiceBoost = on
        log("voice boost \(on ? "on" : "off"), so far: \(VoiceBoost.report(player?.currentItem?.audioMix))")
        updateMix()
        // The stream being moved to was made with the old setting.
        restartMove()
    }

    func setLocked(_ locked: Bool) {
        model?.isLocked = locked
        model?.showControls()
    }

    func useWebPlayer() {
        exit(reason: "web-button", resume: .current)
    }

    func setZoomed(_ zoomed: Bool) {
        guard let model, model.isZoomed != zoomed, !zoomed || model.isLandscape else { return }
        model.isZoomed = zoomed
        surface?.playerLayer.videoGravity = zoomed ? .resizeAspectFill : .resizeAspect
    }

    private func refreshLike() {
        guard let videoId, videoId.isYouTubeVideoID else { return }
        page("currentLike('\(videoId)')") { [weak self] result in
            guard let self, videoId == self.videoId, let state = result as? String else { return }
            self.model?.likeState = state
        }
    }

    /// The icon changes only once the page shows the change. If it never does (signed out, say),
    /// full screen is left so that whatever the page is asking can be seen.
    func rate(_ like: Bool) {
        guard let videoId, videoId.isYouTubeVideoID else { return }
        let serial = serial
        model?.showControls()
        likeTask?.cancel()
        likeTask = Task { [weak self] in
            let before = await self?.pageText("rate('\(videoId)','\(like ? "like" : "dislike")')")
            guard let self, serial == self.serial else { return }
            if let before {
                for delay in [0.3, 0.7, 1.5] {
                    try? await Task.sleep(for: .seconds(delay))
                    let now = await self.pageText("currentLike('\(videoId)')")
                    guard !Task.isCancelled, serial == self.serial else { return }
                    if let now, now != before {
                        self.model?.likeState = now
                        self.log("rated: \(now)")
                        return
                    }
                }
            }
            self.log("rating not confirmed (button=\(before == nil ? 0 : 1))", level: "warn")
            self.setFullscreen(false)
        }
    }

    func openPanel(_ panel: NativePlayerPanel) {
        guard let videoId, videoId.isYouTubeVideoID else { return }
        setFullscreen(false)
        page("openPanel('\(videoId)','\(panel.rawValue)')") { [weak self] result in
            if result as? Bool != true { self?.log("no \(panel.rawValue) button on the page", level: "warn") }
        }
    }

    private func pageText(_ call: String) async -> String? {
        await withCheckedContinuation { continuation in
            page(call) { continuation.resume(returning: $0 as? String) }
        }
    }

    private func pipChanged(_ active: Bool) {
        model?.isPiP = active
        log("picture in picture \(active ? "started" : "stopped")")
        updateMix()
        noteUsage()
        updatePower()
        catchUpModel()
        guard let surface, let player else { return }
        if active {
            surface.playerLayer.player = player
        } else if UIApplication.shared.applicationState == .background {
            surface.playerLayer.player = nil
        }
    }
}
