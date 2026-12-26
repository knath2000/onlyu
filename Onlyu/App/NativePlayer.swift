import AVFoundation
import AVKit
import UIKit
import WebKit

/// The optional native player: Apple's player over the watch page, for one video at a time.
/// The web player stays the default. Page half: `Scripts/native-player.js`.
///
/// One cookie-free request is made when the button is tapped, with no retries and no other
/// client. The web video keeps playing until the stream is ready, and is left untouched if
/// YouTube refuses. The stream address is never logged.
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
        let title: String
        let channel: String
    }

    private let webViewProvider: () -> WKWebView?
    private let diagnostics: DiagnosticsStore
    private let nowPlaying: NowPlayingCenter

    /// Before Apple's player takes over: the other native and lock screen paths stand down.
    var onActivate: (() -> Void)?
    /// Native playback stopped while the app was off screen; the web player takes over.
    var onBackgroundExit: (() -> Void)?
    var onEnded: ((PlayerEvent) -> Void)?

    private(set) var isActive = false
    var videoId: String? { source?.videoId }
    private var source: Source?
    /// Bumped on every request and exit, so a late answer for an earlier video is ignored.
    private var serial = 0
    private var loadTask: Task<Void, Never>?

    private var player: AVPlayer?
    private var controller: AVPlayerViewController?
    private var container: UIView?
    private var pageRect = CGRect.zero
    private var timeObserver: Any?
    private var statusObservation: NSKeyValueObservation?
    private var controlObservation: NSKeyValueObservation?
    private var observers: [NSObjectProtocol] = []
    private var isFullscreen = false
    private var isPiP = false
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
        page("setState('loading')")
        log("requested \(id) at \(Int(message.time ?? 0))s")
        loadTask = Task { [weak self] in
            await self?.load(videoId: id, hl: message.hl, gl: message.gl, serial: serial)
        }
    }

    /// The player moved or changed size on the page.
    func updateRect(_ message: NativePlayerMessage) {
        guard let x = message.x, let y = message.y, let width = message.width, let height = message.height,
              width > 1, height > 1, let webView = webViewProvider() else { return }
        let viewport = message.viewportWidth ?? 0
        let scale = viewport > 1 ? webView.bounds.width / CGFloat(viewport) : 1
        pageRect = CGRect(x: CGFloat(x) * scale, y: CGFloat(y) * scale,
                          width: CGFloat(width) * scale, height: CGFloat(height) * scale)
        layoutContainer()
    }

    private func layoutContainer() {
        // In fullscreen AVKit owns the player's view.
        guard !isFullscreen, let container else { return }
        container.frame = pageRect
        container.superview?.bringSubviewToFront(container)
    }

    // MARK: Loading

    private func load(videoId: String, hl: String?, gl: String?, serial: Int) async {
        let startedAt = Date()
        let manifest: URL?
        do {
            manifest = try await requestManifest(videoId: videoId, hl: hl, gl: gl)
        } catch {
            guard serial == self.serial else { return }
            log("request failed: \(Self.describe(error))", level: "warn")
            refuse("Couldn't reach YouTube for the native player")
            return
        }
        guard serial == self.serial else { return }
        guard let manifest else {
            refuse("Native player isn't available for this video")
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
            refuse("The native player couldn't load this video")
            return
        }
        // Now the web video stops, and says where it was.
        page("handover('\(videoId)')") { [weak self] result in
            guard let self, serial == self.serial else { return }
            guard let text = result as? String,
                  let answer = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
                  answer["ok"] as? Bool == true else {
                self.log("handover refused by the page", level: "warn")
                self.refuse("Couldn't switch this video to the native player")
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
        let isLive = (json?["videoDetails"] as? [String: Any])?["isLive"] as? Bool ?? false
        let streaming = json?["streamingData"] as? [String: Any]
        let manifest = (streaming?["hlsManifestUrl"] as? String).flatMap { URL(string: $0) }
        let playable = http == 200 && status == "OK" && manifest != nil && !isLive
        log("response \(videoId) http=\(http) status=\(status) hls=\(manifest != nil ? 1 : 0) " +
            "live=\(isLive ? 1 : 0) reason=\(reason)", level: playable ? "info" : "warn")
        return playable ? manifest : nil
    }

    /// Nothing changed yet: the web video carries on.
    private func refuse(_ message: String) {
        loadTask = nil
        source = nil
        page("setState('idle')")
        showMessage(message)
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
            return
        }
        isActive = true
        hasEnded = false
        resumeAfterInterruption = false
        onActivate?()
        if !PlaybackAudioSession.activateExclusive() {
            log("audio session not exclusive: \(PlaybackAudioSession.lastErrorDescription ?? "-")", level: "warn")
        }

        let controller = AVPlayerViewController()
        controller.updatesNowPlayingInfoCenter = false
        controller.delegate = self
        controller.player = player
        let container = UIView(frame: pageRect)
        container.backgroundColor = .black
        parent.addChild(controller)
        controller.view.frame = container.bounds
        controller.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.addSubview(controller.view)
        container.addSubview(makeWebButton(in: container.bounds))
        webView.scrollView.addSubview(container)
        controller.didMove(toParent: parent)

        self.player = player
        self.controller = controller
        self.container = container
        observe(player: player, item: item)
        nowPlaying.attach(.native, self)
        page("setState('active')")

        player.defaultRate = rate
        player.seek(to: CMTime(seconds: max(0, time), preferredTimescale: 600),
                    toleranceBefore: .zero, toleranceAfter: CMTime(seconds: 0.5, preferredTimescale: 600))
        if playing { player.play() }
        publish()
        log("switched at \(Int(time))s playing=\(playing ? 1 : 0) rate=\(rate)")
        logFirstFrame(serial: serial, startedAt: startedAt)
    }

    private func makeWebButton(in bounds: CGRect) -> UIButton {
        var configuration = UIButton.Configuration.filled()
        configuration.title = "Web player"
        configuration.baseBackgroundColor = UIColor(white: 0, alpha: 0.55)
        configuration.baseForegroundColor = .white
        configuration.cornerStyle = .capsule
        configuration.buttonSize = .mini
        let button = UIButton(configuration: configuration, primaryAction: UIAction { [weak self] _ in
            self?.exit(reason: "web-button", resume: .current)
        })
        button.accessibilityIdentifier = "onlyu-web-player"
        // Apple's controls use both top corners.
        button.sizeToFit()
        button.frame.origin = CGPoint(x: (bounds.width - button.frame.width) / 2, y: 8)
        button.autoresizingMask = [.flexibleLeftMargin, .flexibleRightMargin, .flexibleBottomMargin]
        return button
    }

    private func observe(player: AVPlayer, item: AVPlayerItem) {
        statusObservation = item.observe(\.status) { [weak self] item, _ in
            guard item.status == .failed else { return }
            let text = item.error.map(Self.describe) ?? "unknown"
            Task { @MainActor [weak self] in self?.failed("item: \(text)") }
        }
        controlObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
            Task { @MainActor [weak self] in self?.controlChanged() }
        }
        timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 1, preferredTimescale: 2),
                                                      queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.publish() }
        }
        let center = NotificationCenter.default
        func add(_ name: Notification.Name, object: Any?, _ action: @escaping @MainActor (NativePlayer, Notification) -> Void) {
            observers.append(center.addObserver(forName: name, object: object, queue: .main) { [weak self] note in
                MainActor.assumeIsolated {
                    if let self { action(self, note) }
                }
            })
        }
        add(.AVPlayerItemDidPlayToEndTime, object: item) { player, _ in player.ended() }
        add(.AVPlayerItemFailedToPlayToEndTime, object: item) { player, note in
            let error = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
            player.failed("play-to-end: \(error.map(Self.describe) ?? "unknown")")
        }
        add(.AVPlayerItemPlaybackStalled, object: item) { player, _ in
            player.log("stalled", level: "warn")
        }
        add(.AVPlayerItemTimeJumped, object: item) { player, _ in
            player.publish()
        }
        add(UIApplication.willEnterForegroundNotification, object: nil) { player, _ in
            player.controller?.player = player.player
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
                guard let self, serial == self.serial, let controller = self.controller,
                      let player = self.player else { return }
                if controller.isReadyForDisplay {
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

    private func controlChanged() {
        guard let player else { return }
        if player.timeControlStatus == .paused {
            pausedAt = Date()
        } else {
            hasEnded = false
        }
        publish()
    }

    private func ended() {
        guard isActive, let source else { return }
        hasEnded = true
        log("ended")
        publish()
        onEnded?(PlayerEvent(dictionary: [
            "event": "ended", "videoId": source.videoId, "title": source.title,
            "channel": source.channel, "duration": duration, "currentTime": duration
        ]))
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
        if loadTask != nil {
            cancelLoading(reason: "background")
            return
        }
        guard isActive, !isPiP else { return }
        controller?.player = nil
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

        player.pause()
        if let timeObserver { player.removeTimeObserver(timeObserver) }
        timeObserver = nil
        statusObservation = nil
        controlObservation = nil
        observers.forEach(NotificationCenter.default.removeObserver)
        observers.removeAll()
        if let controller {
            controller.delegate = nil
            if isFullscreen { controller.dismiss(animated: false) }
            controller.player = nil
            controller.willMove(toParent: nil)
            controller.view.removeFromSuperview()
            controller.removeFromParent()
        }
        container?.removeFromSuperview()
        container = nil
        controller = nil
        self.player = nil
        self.source = nil
        isFullscreen = false
        isPiP = false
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
    }

    // MARK: Lock screen

    func remotePlay() {
        guard isActive, let player else { return }
        if hasEnded || (duration > 0 && position >= duration - 0.5) {
            hasEnded = false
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
        hasEnded = false
        player?.seek(to: CMTime(seconds: max(0, position), preferredTimescale: 600)) { [weak self] _ in
            Task { @MainActor [weak self] in self?.publish() }
        }
    }

    func remoteRestart() {
        hasEnded = false
        player?.seek(to: .zero)
        remotePlay()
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

extension NativePlayer: @preconcurrency AVPlayerViewControllerDelegate {
    func playerViewController(_ playerViewController: AVPlayerViewController,
                              willBeginFullScreenPresentationWithAnimationCoordinator coordinator: UIViewControllerTransitionCoordinator) {
        isFullscreen = true
    }

    func playerViewController(_ playerViewController: AVPlayerViewController,
                              willEndFullScreenPresentationWithAnimationCoordinator coordinator: UIViewControllerTransitionCoordinator) {
        let wasPlaying = player?.timeControlStatus != .paused
        coordinator.animate(alongsideTransition: nil) { [weak self] context in
            MainActor.assumeIsolated {
                guard let self, !context.isCancelled else { return }
                self.isFullscreen = false
                self.layoutContainer()
                // AVKit pauses when fullscreen is closed.
                if wasPlaying { self.player?.play() }
            }
        }
    }

    func playerViewControllerWillStartPictureInPicture(_ playerViewController: AVPlayerViewController) {
        isPiP = true
        playerViewController.player = player
        log("picture in picture started")
    }

    func playerViewControllerDidStopPictureInPicture(_ playerViewController: AVPlayerViewController) {
        isPiP = false
        log("picture in picture stopped")
        if UIApplication.shared.applicationState == .background { playerViewController.player = nil }
    }

    func playerViewController(_ playerViewController: AVPlayerViewController,
                              restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void) {
        completionHandler(true)
    }
}
