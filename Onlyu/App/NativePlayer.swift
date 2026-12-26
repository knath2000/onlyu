import AVFoundation
import SwiftUI
import UIKit
import WebKit

/// The native player: our own controls over an `AVPlayer` on the watch page or its miniplayer
/// card. It starts by itself for each video (`NativeStartPolicy`) or from the button, with the
/// web player as fallback. Page half: `Scripts/native-player.js`.
///
/// One cookie-free request is made per video, with no retries and no other client. The web
/// video plays on until the stream is ready, and is left untouched if YouTube refuses. The
/// stream address is never logged.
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
    }

    private struct Source {
        let videoId: String
        var title: String
        var channel: String
    }

    private let webViewProvider: () -> WKWebView?
    private let diagnostics: DiagnosticsStore
    private let nowPlaying: NowPlayingCenter

    /// The chevron, after native has ended.
    var onMinimise: (() -> Void)?
    var onNext: (() -> Void)?
    var onPrevious: ((Double) -> Void)?
    var onRestoreFromPiP: (() -> Void)?
    /// The queue's next video: "" if it picks only then, nil if there is none.
    var queuedNext: (() -> String?)?
    /// Before Apple's player takes over: the other native and lock screen paths stand down.
    var onActivate: (() -> Void)?
    /// Native playback stopped while the app was off screen; the web player takes over.
    var onBackgroundExit: (() -> Void)?
    var onEnded: ((PlayerEvent) -> Void)?
    var onPlaying: ((PlayerEvent) -> Void)?
    /// An automatic start succeeded or gave up, so the loading cover can go.
    var onStartResolved: (() -> Void)?
    /// Whether the watch view is the miniplayer card.
    var isCardShown: () -> Bool = { false }
    var onCardExpand: (() -> Void)?
    var onCardClose: (() -> Void)?
    /// The next video didn't load, and the page is already on it.
    var onSwitchFailed: (() -> Void)?
    /// Native stopped by itself on the card: the page has to make its own.
    var onCardLost: (() -> Void)?

    private(set) var policy = NativeStartPolicy()
    private(set) var isActive = false
    var videoId: String? { source?.videoId }
    /// A stream is being requested or prepared.
    var isLoading: Bool { loadTask != nil }
    /// The current video's stream is in the player.
    var isStreaming: Bool { isActive && player?.currentItem?.status == .readyToPlay }
    /// The page's suggestion, for "next" while the page itself may be asleep.
    var upNextId: String? { isActive ? model?.upNext?.id : nil }
    static var alwaysNative: Bool {
        UserDefaults.standard.object(forKey: NativeStartPolicy.settingKey) as? Bool ?? true
    }
    private var language: String?
    private var region: String?
    private var itemObservers: [NSObjectProtocol] = []
    private var backgroundTask = UIBackgroundTaskIdentifier.invalid
    private var source: Source?
    /// Bumped on every request and exit, so a late answer for an earlier video is ignored.
    private var serial = 0
    private var loadTask: Task<Void, Never>?

    private var player: AVPlayer?
    private var surface: NativePlayerSurface?
    private var model: NativePlayerModel?
    private var overlay: UIHostingController<NativePlayerOverlay>?
    private var container: UIView?
    private weak var pageParent: UIViewController?
    private var fullscreen: NativeFullscreenController?
    private weak var sheet: UIViewController?
    private var countdownTask: Task<Void, Never>?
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
    private var observers: [NSObjectProtocol] = []
    private var hasEnded = false
    private var pausedAt = Date.distantPast
    private var resumeAfterInterruption = false

    private let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        return URLSession(configuration: config)
    }()

    private static let readyTimeout: TimeInterval = 12

    init(webViewProvider: @escaping () -> WKWebView?,
         diagnostics: DiagnosticsStore,
         nowPlaying: NowPlayingCenter) {
        self.webViewProvider = webViewProvider
        self.diagnostics = diagnostics
        self.nowPlaying = nowPlaying
        super.init()
        NotificationCenter.default.addObserver(
            self, selector: #selector(appDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification, object: nil
        )
    }

    private func log(_ message: String, level: String = "info") {
        diagnostics.appendLog(script: "native-player", level: level, message: message)
    }

    private func page(_ call: String, completion: ((Any?) -> Void)? = nil) {
        let js = "(function(){try{var p=window.__onlyuNativePlayer;return p&&!p.passive?p.\(call):null;}catch(e){return null;}})()"
        webViewProvider()?.evaluateJavaScript(js) { result, _ in completion?(result) }
    }

    // MARK: Messages from the page

    /// The button was tapped. `message.videoId` has been checked against the open video.
    func request(_ message: NativePlayerMessage) {
        guard !isActive, loadTask == nil, let id = message.videoId, id.isYouTubeVideoID else { return }
        updateRect(message)
        guard pageRect.width > 1 else {
            log("no player position for \(id)", level: "warn")
            return
        }
        serial += 1
        let serial = serial
        source = Source(videoId: id, title: message.title ?? "", channel: message.channel ?? "")
        remember(message)
        page("setState('loading')")
        log("requested \(id) at \(Int(message.time ?? 0))s")
        loadTask = Task { [weak self] in
            await self?.load(videoId: id, hl: message.hl, gl: message.gl, serial: serial)
        }
    }

    private func remember(_ message: NativePlayerMessage) {
        if let hl = message.hl, !hl.isEmpty { language = hl }
        if let gl = message.gl, !gl.isEmpty { region = gl }
    }

    // MARK: Starting by itself

    func videoOpened() { policy.opened() }

    /// Starts for `videoId` if the rules allow. The page may still be loading: the request is
    /// made at once, and the video is taken over once the web player has begun.
    func autoStart(videoId: String) {
        guard !isActive, loadTask == nil, videoId.isYouTubeVideoID,
              UIApplication.shared.applicationState != .background,
              policy.claim(videoId, enabled: Self.alwaysNative) else { return }
        serial += 1
        let serial = serial
        source = Source(videoId: videoId, title: "", channel: "")
        log("requested \(videoId) (automatic)")
        loadTask = Task { [weak self] in
            await self?.load(videoId: videoId, hl: self?.language, gl: self?.region, serial: serial, automatic: true)
        }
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

    private func layoutContainer() {
        // In full screen, or on the card, the player belongs to that view.
        guard fullscreen == nil, model?.isCard != true, let container else { return }
        container.frame = pageRect
        container.superview?.bringSubviewToFront(container)
    }

    // MARK: Loading

    private func load(videoId: String, hl: String?, gl: String?, serial: Int, automatic: Bool = false) async {
        let startedAt = Date()
        let manifest: URL?
        do {
            manifest = try await requestManifest(videoId: videoId, hl: hl, gl: gl)
        } catch {
            guard serial == self.serial else { return }
            log("request failed: \(Self.describe(error))", level: "warn")
            refuse("Couldn't reach YouTube for the native player", quietly: automatic)
            return
        }
        guard serial == self.serial else { return }
        guard let manifest else {
            refuse("Native player isn't available for this video", quietly: automatic)
            return
        }
        let item = AVPlayerItem(url: manifest)
        let player = AVPlayer(playerItem: item)
        player.actionAtItemEnd = .pause
        player.audiovisualBackgroundPlaybackPolicy = .continuesIfPossible
        let deadline = Date().addingTimeInterval(Self.readyTimeout)
        while item.status == .unknown, Date() < deadline {
            try? await Task.sleep(for: .milliseconds(50))
            guard serial == self.serial else { return }
        }
        guard item.status == .readyToPlay else {
            log("stream not ready: \(item.error.map(Self.describe) ?? "timeout")", level: "warn")
            refuse("The native player couldn't load this video", quietly: automatic)
            return
        }
        if automatic {
            guard let (shot, message) = await pageSnapshot(videoId: videoId, serial: serial, seconds: 8,
                                                           until: { $0.started || $0.live }),
                  !shot.live else {
                if serial == self.serial { refuse("", quietly: true) }
                return
            }
            source?.title = message.title ?? ""
            source?.channel = message.channel ?? ""
            updateRect(message)
        }
        // Now the web video stops, and says where it was.
        page("handover('\(videoId)')") { [weak self] result in
            guard let self, serial == self.serial else { return }
            guard let text = result as? String,
                  let answer = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
                  answer["ok"] as? Bool == true else {
                self.log("handover refused by the page", level: "warn")
                self.refuse("Couldn't switch this video to the native player", quietly: automatic)
                return
            }
            self.activate(player: player, item: item,
                          time: (answer["time"] as? NSNumber)?.doubleValue ?? 0,
                          playing: answer["playing"] as? Bool ?? true,
                          rate: (answer["rate"] as? NSNumber)?.floatValue ?? 1,
                          startedAt: startedAt)
        }
    }

    /// The same request the phone test used: one `IOS_PRODUCER` call for an HLS manifest.
    private func requestManifest(videoId: String, hl: String?, gl: String?) async throws -> URL? {
        guard let url = URL(string: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false") else {
            throw URLError(.badURL)
        }
        let version = "0.147.945"
        let userAgent = "com.google.ios.youtubeproducer/\(version) (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)"
        var client: [String: Any] = [
            "clientName": "IOS_PRODUCER",
            "clientVersion": version,
            "deviceMake": "Apple",
            "deviceModel": "iPhone16,2",
            "osName": "iPhone",
            "osVersion": "18.3.2.22D82",
            "userAgent": userAgent
        ]
        client["hl"] = (hl?.isEmpty == false) ? hl : "en"
        client["gl"] = (gl?.isEmpty == false) ? gl : "US"
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "context": ["client": client],
            "videoId": videoId,
            "contentCheckOk": true,
            "racyCheckOk": true
        ] as [String: Any])
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("92", forHTTPHeaderField: "X-YouTube-Client-Name")
        request.setValue(version, forHTTPHeaderField: "X-YouTube-Client-Version")

        let (data, response) = try await session.data(for: request)
        let http = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let playability = json?["playabilityStatus"] as? [String: Any]
        let status = playability?["status"] as? String ?? "?"
        let reason = String((playability?["reason"] as? String ?? "-").prefix(120))
        let wasBlocked = policy.blocked
        policy.answered(http: http, status: status, reason: reason)
        if policy.blocked, !wasBlocked {
            log("YouTube refused this device; no automatic native player until next launch", level: "warn")
        }
        let isLive = (json?["videoDetails"] as? [String: Any])?["isLive"] as? Bool ?? false
        let streaming = json?["streamingData"] as? [String: Any]
        let manifest = (streaming?["hlsManifestUrl"] as? String).flatMap { URL(string: $0) }
        let playable = http == 200 && status == "OK" && manifest != nil && !isLive
        log("response \(videoId) http=\(http) status=\(status) hls=\(manifest != nil ? 1 : 0) " +
            "live=\(isLive ? 1 : 0) reason=\(reason)", level: playable ? "info" : "warn")
        return playable ? manifest : nil
    }

    /// Nothing changed yet: the web video carries on.
    private func refuse(_ message: String, quietly: Bool = false) {
        loadTask = nil
        source = nil
        page("setState('idle')")
        if !quietly { showMessage(message) }
        onStartResolved?()
    }

    private func showMessage(_ text: String) {
        guard let host = webViewProvider(), !host.isHidden else { return }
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
        label.frame = CGRect(x: (host.bounds.width - size.width) / 2,
                             y: host.bounds.height - size.height - max(host.safeAreaInsets.bottom, 12) - 12,
                             width: size.width, height: size.height)
        host.addSubview(label)
        UIView.animate(withDuration: 0.3, delay: 3, options: [], animations: { label.alpha = 0 },
                       completion: { _ in label.removeFromSuperview() })
    }

    // MARK: Active

    private func activate(player: AVPlayer, item: AVPlayerItem, time: Double, playing: Bool,
                          rate: Float, startedAt: Date) {
        loadTask = nil
        guard let webView = webViewProvider(), let parent = Self.viewController(of: webView) else {
            log("no view to show the player in", level: "error")
            source = nil
            page("restore('\(videoId ?? "")',\(time),\(playing),\(rate))")
            onStartResolved?()
            return
        }
        isActive = true
        hasEnded = false
        resumeAfterInterruption = false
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
        self.surface = surface
        self.overlay = overlay
        self.container = container
        pageParent = parent
        surface.attach(player)
        observe(player: player, item: item)
        nowPlaying.attach(.native, self)
        page("setState('active')")

        player.defaultRate = rate
        player.seek(to: CMTime(seconds: max(0, time), preferredTimescale: 600),
                    toleranceBefore: .zero, toleranceAfter: CMTime(seconds: 0.5, preferredTimescale: 600))
        if playing { player.play() }
        model.time = max(0, time)
        model.isPlaying = playing
        model.showControls()
        publish()
        loadTracks(item: item)
        loadDetails(serial: serial)
        log("switched at \(Int(time))s playing=\(playing ? 1 : 0) rate=\(rate)")
        logFirstFrame(serial: serial, startedAt: startedAt)
        if isCardShown() { setCard(true) }
        reportPlaying()
        onStartResolved?()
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
        serial += 1
        let serial = serial
        loadTask?.cancel()
        countdownTask?.cancel()
        detailsTask?.cancel()
        tracksTask?.cancel()
        likeTask?.cancel()
        policy.opened()
        _ = policy.claim(videoId, enabled: Self.alwaysNative)
        holdInBackground()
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
        model.clearVideo()
        log("switching to \(videoId)")
        loadTask = Task { [weak self] in
            await self?.loadNext(videoId: videoId, serial: serial)
        }
    }

    private func loadNext(videoId: String, serial: Int) async {
        let manifest = try? await requestManifest(videoId: videoId, hl: language, gl: region)
        guard serial == self.serial else { return }
        guard let manifest, let player else { return switchFailed("no stream") }
        let item = AVPlayerItem(url: manifest)
        player.replaceCurrentItem(with: item)
        let deadline = Date().addingTimeInterval(Self.readyTimeout)
        while item.status == .unknown, Date() < deadline {
            try? await Task.sleep(for: .milliseconds(50))
            guard serial == self.serial else { return }
        }
        guard item.status == .readyToPlay else { return switchFailed("not ready") }
        observe(item: item)
        player.play()
        publish()
        loadTracks(item: item)
        reportPlaying()
        releaseBackground()
        // The page follows in its own time: then its video is paused and its details read.
        guard let (_, message) = await pageSnapshot(videoId: videoId, serial: serial, seconds: 25,
                                                    until: { _ in true }) else {
            if serial == self.serial { loadTask = nil }
            return
        }
        loadTask = nil
        source?.title = message.title ?? ""
        source?.channel = message.channel ?? ""
        model?.title = message.title ?? ""
        model?.channel = message.channel ?? ""
        updateRect(message)
        page("handover('\(videoId)')")
        page("setState('active')")
        model?.queuedNext = queuedNext?()
        publish()
        reportPlaying()
        loadDetails(serial: serial)
    }

    private func switchFailed(_ detail: String) {
        log("next video failed: \(detail)", level: "warn")
        loadTask = nil
        exit(reason: "switch-failed", resume: .none)
        onSwitchFailed?()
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
        } else {
            guard model.isCard else { return }
            model.isCard = false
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
            model.qualities = sizes.keys.sorted(by: >).map { VideoQuality(height: $0, size: sizes[$0]!) }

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
            }
            self.log("tracks: captions=\(self.captionOptions.count) audio=\(self.audioOptions.count) " +
                     "qualities=\(model.qualities.map { String($0.height) }.joined(separator: ","))")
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
        if let group = captionGroup { player?.currentItem?.select(option, in: group) }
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

    private func observe(item: AVPlayerItem) {
        removeItemObservers()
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

    private func observe(player: AVPlayer, item: AVPlayerItem) {
        observe(item: item)
        controlObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
            Task { @MainActor [weak self] in self?.controlChanged() }
        }
        timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 1, preferredTimescale: 2),
                                                      queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.publish() }
        }
        uiObserver = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.25, preferredTimescale: 600),
                                                    queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.refreshModel() }
        }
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
        }
        add(AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance()) { player, note in
            player.interrupted(note)
        }
        add(AVAudioSession.routeChangeNotification, object: AVAudioSession.sharedInstance()) { player, note in
            player.routeChanged(note)
        }
    }

    private func logFirstFrame(serial: Int, startedAt: Date) {
        Task { [weak self] in
            let deadline = Date().addingTimeInterval(15)
            while Date() < deadline {
                try? await Task.sleep(for: .milliseconds(100))
                guard let self, serial == self.serial, let surface = self.surface,
                      let player = self.player else { return }
                if surface.playerLayer.isReadyForDisplay {
                    let size = player.currentItem?.presentationSize ?? .zero
                    self.log("first frame \(String(format: "%.2f", Date().timeIntervalSince(startedAt)))s after tap " +
                             "size=\(Int(size.width))x\(Int(size.height))")
                    return
                }
            }
            guard let self, serial == self.serial, self.isActive else { return }
            self.log("no first frame after 15 s", level: "warn")
        }
    }

    // MARK: Events

    private var position: Double {
        let seconds = player?.currentTime().seconds ?? 0
        return seconds.isFinite ? max(0, seconds) : 0
    }

    private var duration: Double {
        let seconds = player?.currentItem?.duration.seconds ?? 0
        return seconds.isFinite ? max(0, seconds) : 0
    }

    private func publish() {
        guard isActive, let player, let source else { return }
        let playing = player.timeControlStatus != .paused
        nowPlaying.publish(NowPlayingEntry(videoId: source.videoId, title: source.title, artist: source.channel,
                                           duration: duration, elapsed: position,
                                           rate: playing ? Double(player.rate) : 0,
                                           defaultRate: Double(player.defaultRate)),
                           from: .native)
    }

    private func refreshModel() {
        guard isActive, let player, let model else { return }
        if seekTarget == nil { model.time = position }
        model.duration = duration
        let ranges = player.currentItem?.loadedTimeRanges.map(\.timeRangeValue) ?? []
        let buffered = ranges.map { $0.end.seconds }.filter(\.isFinite).max() ?? 0
        if model.buffered != buffered { model.buffered = buffered }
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
        publish()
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
        publish()
        let endedSerial = serial
        onEnded?(PlayerEvent(dictionary: [
            "event": "ended", "videoId": source.videoId, "title": source.title,
            "channel": source.channel, "duration": duration, "currentTime": duration
        ]))
        // The queue may have taken over, which ends native.
        if isActive, serial == endedSerial, model?.autoplay == true { startUpNext() }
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
        log("failed \(detail)", level: "error")
        exit(reason: "failed", resume: .current)
        showMessage("Native playback stopped; back to the web player")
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
        if loadTask != nil, !isActive {
            cancelLoading(reason: "background")
            onStartResolved?()
            return
        }
        guard isActive, let surface, !surface.isPiPActive, player?.isExternalPlaybackActive != true else { return }
        surface.playerLayer.player = nil
        log("entered background, player detached")
    }

    // MARK: Exit

    private func cancelLoading(reason: String) {
        serial += 1
        loadTask?.cancel()
        loadTask = nil
        source = nil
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
        serial += 1
        isActive = false
        let time = resume == .fromStart ? 0 : position
        let playing = resume == .fromStart || (!hasEnded && player.timeControlStatus != .paused)
        let rate = player.defaultRate
        log("exit (\(reason)) at \(Int(position))s")
        let cardLost = model?.isCard == true && (reason == "failed" || reason == "switch-failed")

        player.pause()
        if let timeObserver { player.removeTimeObserver(timeObserver) }
        timeObserver = nil
        if let uiObserver { player.removeTimeObserver(uiObserver) }
        uiObserver = nil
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
        releaseBackground()
        removeItemObservers()
        controlObservation = nil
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
        if away {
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
            player.seek(to: .zero)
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
        player?.seek(to: .zero)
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
        model?.time = target
        player.seek(to: CMTime(seconds: target, preferredTimescale: 600),
                    toleranceBefore: CMTime(seconds: 0.25, preferredTimescale: 600),
                    toleranceAfter: CMTime(seconds: 0.25, preferredTimescale: 600)) { [weak self] finished in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if finished { self.seekTarget = nil }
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
    }

    func selectAudio(_ index: Int) {
        guard let group = audioGroup, audioOptions.indices.contains(index) else { return }
        player?.currentItem?.select(audioOptions[index], in: group)
        model?.audioTrack = index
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
        let view = NativePlayerSheetView(sheet: kind, model: model, controls: self) { [weak self] in
            self?.sheet?.dismiss(animated: true)
            self?.sheet = nil
        }
        let controller = UIHostingController(rootView: view)
        controller.sheetPresentationController?.detents = [.medium(), .large()]
        controller.sheetPresentationController?.prefersGrabberVisible = true
        sheet = controller
        top.present(controller, animated: true)
        model.showControls()
    }

    func setSpeed(_ speed: Float) {
        guard let player else { return }
        player.defaultRate = speed
        if player.timeControlStatus != .paused { player.rate = speed }
        model?.speed = speed
        publish()
    }

    /// A ceiling, so playback isn't interrupted. A weak connection can still go lower.
    func setQuality(_ height: Int) {
        let size = model?.qualities.first { $0.height == height }?.size ?? .zero
        player?.currentItem?.preferredMaximumResolution = size
        model?.quality = size == .zero ? 0 : height
        log("quality ceiling \(model?.quality ?? 0)")
    }

    func setLoop(_ loop: Bool) {
        model?.loops = loop
        if loop { cancelUpNext() }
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
        guard let surface, let player else { return }
        if active {
            surface.playerLayer.player = player
        } else if UIApplication.shared.applicationState == .background {
            surface.playerLayer.player = nil
        }
    }
}
