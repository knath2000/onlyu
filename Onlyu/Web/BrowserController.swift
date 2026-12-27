import Network
import UIKit
import WebKit

/// Colors and pulse shared by the loading skeletons.
private enum SkeletonStyle {
    static let surfaceColor = UIColor(red: 0x0F / 255.0, green: 0x0F / 255.0, blue: 0x0F / 255.0, alpha: 1)
    static let boneColor = UIColor(red: 0x24 / 255.0, green: 0x24 / 255.0, blue: 0x24 / 255.0, alpha: 1)
    static let subtleBoneColor = UIColor(red: 0x1A / 255.0, green: 0x1A / 255.0, blue: 0x1A / 255.0, alpha: 1)
    private static let pulseKey = "onlyu.skeleton.pulse"

    static func startPulse(on layer: CALayer) {
        stopPulse(on: layer)
        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 0.55
        pulse.toValue = 1.0
        pulse.duration = 0.95
        pulse.autoreverses = true
        pulse.repeatCount = .infinity
        pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        // Survives a trip to the background while loading.
        pulse.isRemovedOnCompletion = false
        layer.add(pulse, forKey: pulseKey)
    }

    static func stopPulse(on layer: CALayer) {
        layer.removeAnimation(forKey: pulseKey)
    }
}

/// Shown over the browse web view while Home loads (app launch and pull-to-refresh): a skeleton
/// of the feed.
final class HomeLoadingCoverView: UIView {
    private struct Card {
        let thumb = UIView()
        let avatar = UIView()
        let title1 = UIView()
        let title2 = UIView()
        let meta = UIView()
        var views: [UIView] { [thumb, avatar, title1, title2, meta] }
    }

    /// Height of the status bar area the cover also fills; the skeleton starts below it.
    var topInset: CGFloat = 0 {
        didSet { if topInset != oldValue { setNeedsLayout() } }
    }

    private let skeletonContainer = UIView()
    private let headerTitle = UIView()
    private let headerIcons: [UIView] = (0..<2).map { _ in UIView() }
    private let chips: [UIView] = (0..<5).map { _ in UIView() }
    private let cards: [Card] = (0..<4).map { _ in Card() }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = SkeletonStyle.surfaceColor
        clipsToBounds = true
        isAccessibilityElement = true
        accessibilityIdentifier = "home-loading-cover"
        accessibilityLabel = "Loading Home"
        accessibilityViewIsModal = true

        addSubview(skeletonContainer)
        for view in [headerTitle] + headerIcons + chips + cards.flatMap(\.views) {
            view.backgroundColor = SkeletonStyle.boneColor
            view.layer.cornerRadius = 4
            skeletonContainer.addSubview(view)
        }
        for icon in headerIcons { icon.layer.cornerRadius = 12 }
        for chip in chips { chip.layer.cornerRadius = 8 }
        for card in cards {
            card.thumb.backgroundColor = SkeletonStyle.subtleBoneColor
            card.thumb.layer.cornerRadius = 8
            card.avatar.layer.cornerRadius = 18
        }
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func layoutSubviews() {
        super.layoutSubviews()
        skeletonContainer.frame = bounds.inset(by: UIEdgeInsets(top: topInset, left: 0, bottom: 0, right: 0))
        let w = bounds.width
        let pad: CGFloat = 12

        // Header row (48 pt, like the page's own).
        headerTitle.frame = CGRect(x: pad, y: 14, width: 96, height: 20)
        for (i, icon) in headerIcons.enumerated() {
            icon.frame = CGRect(x: w - pad - 24 - CGFloat(i) * 44, y: 12, width: 24, height: 24)
        }

        // Topic chips; the last one runs off the edge.
        var x = pad
        for (chip, width) in zip(chips, [44, 76, 92, 68, 104] as [CGFloat]) {
            chip.frame = CGRect(x: x, y: 56, width: width, height: 32)
            x += width + 8
        }

        var y: CGFloat = 104
        let thumbW = max(0, w - pad * 2)
        let textX = pad + 36 + 12
        let textW = max(0, w - textX - pad)
        for card in cards {
            card.thumb.frame = CGRect(x: pad, y: y, width: thumbW, height: thumbW * 9 / 16)
            y = card.thumb.frame.maxY + 12
            card.avatar.frame = CGRect(x: pad, y: y, width: 36, height: 36)
            card.title1.frame = CGRect(x: textX, y: y + 2, width: textW * 0.88, height: 14)
            card.title2.frame = CGRect(x: textX, y: y + 23, width: textW * 0.56, height: 14)
            card.meta.frame = CGRect(x: textX, y: y + 45, width: textW * 0.68, height: 11)
            y += 56 + 24
        }
    }

    func beginLoading() {
        if UIAccessibility.isReduceMotionEnabled {
            SkeletonStyle.stopPulse(on: skeletonContainer.layer)
        } else {
            SkeletonStyle.startPulse(on: skeletonContainer.layer)
        }
    }

    func endLoading() {
        SkeletonStyle.stopPulse(on: skeletonContainer.layer)
    }
}

/// Behind the status bar on the browse page: YouTube's header color while its header shows, and
/// a blur over the feed that fades out just below once the header has scrolled away.
private final class BrowseTopView: UIView {
    /// How far the blur reaches below the status bar.
    static let fade: CGFloat = 20

    /// YouTube's header while its search box is open (#212121).
    private static let searchColor = UIColor(red: 33 / 255, green: 33 / 255, blue: 33 / 255, alpha: 1)

    private let solid = UIView()
    private let blur = UIVisualEffectView()
    private let blurMask = GradientView()
    private let dim = GradientView()
    private var headerVisible = true

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        solid.backgroundColor = SkeletonStyle.surfaceColor
        blurMask.set([(UIColor.black, 0), (.black, 0.5), (.clear, 1)])
        blur.mask = blurMask
        dim.set([(SkeletonStyle.surfaceColor.withAlphaComponent(0.7), 0),
                 (SkeletonStyle.surfaceColor.withAlphaComponent(0), 1)])
        dim.alpha = 0
        for view in [blur, dim, solid] { addSubview(view) }
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func layoutSubviews() {
        super.layoutSubviews()
        for view in [blur, dim] { view.frame = bounds }
        blurMask.frame = blur.bounds
        solid.frame = CGRect(x: 0, y: 0, width: bounds.width, height: max(0, bounds.height - Self.fade))
    }

    /// About as long as YouTube's own header animation.
    func setHeader(visible: Bool, mode: String) {
        // At once, like the page's own change.
        switch mode {
        case "searching": solid.backgroundColor = Self.searchColor
        case "shorts": solid.backgroundColor = .black
        default: solid.backgroundColor = SkeletonStyle.surfaceColor
        }
        guard visible != headerVisible else { return }
        headerVisible = visible
        UIView.animate(withDuration: 0.2, delay: 0, options: [.beginFromCurrentState, .curveEaseOut]) {
            self.solid.alpha = visible ? 1 : 0
            self.dim.alpha = visible ? 0 : 1
            // Animating the effect: a partly transparent blur view doesn't draw properly.
            self.blur.effect = visible ? nil : UIBlurEffect(style: .systemUltraThinMaterialDark)
        }
    }

    private final class GradientView: UIView {
        override class var layerClass: AnyClass { CAGradientLayer.self }

        func set(_ stops: [(color: UIColor, location: Double)]) {
            guard let gradient = layer as? CAGradientLayer else { return }
            gradient.colors = stops.map(\.color.cgColor)
            gradient.locations = stops.map { NSNumber(value: $0.location) }
        }
    }
}

/// Native loading surface shown above the watch web view while a video is being opened.
/// Displays a dark watch-page skeleton until the lifecycle probe reports its primary UI and
/// playback are ready — so the page is revealed as a finished screen rather than in
/// YouTube's video-first paint order.
final class WatchLoadingCoverView: UIView {
    private let skeletonContainer = UIView()
    private let playerBox = UIView()
    private let titleLine1 = UIView()
    private let titleLine2 = UIView()
    private let metaLine = UIView()
    private let avatarCircle = UIView()
    private let channelLine = UIView()
    private let subscribePill = UIView()
    private let actionPills: [UIView] = (0..<4).map { _ in UIView() }
    private let commentsCard = UIView()
    private let commentsLine1 = UIView()
    private let commentsLine2 = UIView()
    private let upNextThumb1 = UIView()
    private let upNextTitle1a = UIView()
    private let upNextTitle1b = UIView()
    private let upNextThumb2 = UIView()
    private let upNextTitle2a = UIView()
    private let upNextTitle2b = UIView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = SkeletonStyle.surfaceColor
        clipsToBounds = true
        isUserInteractionEnabled = true
        accessibilityIdentifier = "watch-loading-cover"
        accessibilityLabel = "Loading video"

        skeletonContainer.backgroundColor = .clear
        skeletonContainer.clipsToBounds = true
        addSubview(skeletonContainer)

        playerBox.backgroundColor = SkeletonStyle.subtleBoneColor
        skeletonContainer.addSubview(playerBox)

        let bones: [(UIView, CGFloat)] = [
            (titleLine1, 4), (titleLine2, 4), (metaLine, 4),
            (channelLine, 4), (subscribePill, 16),
            (commentsLine1, 4), (commentsLine2, 4),
            (upNextThumb1, 8), (upNextTitle1a, 4), (upNextTitle1b, 4),
            (upNextThumb2, 8), (upNextTitle2a, 4), (upNextTitle2b, 4),
        ]
        for (view, radius) in bones {
            view.backgroundColor = SkeletonStyle.boneColor
            view.layer.cornerRadius = radius
            skeletonContainer.addSubview(view)
        }

        avatarCircle.backgroundColor = SkeletonStyle.boneColor
        avatarCircle.clipsToBounds = true
        skeletonContainer.addSubview(avatarCircle)

        for pill in actionPills {
            pill.backgroundColor = SkeletonStyle.boneColor
            pill.layer.cornerRadius = 16
            skeletonContainer.addSubview(pill)
        }

        commentsCard.backgroundColor = SkeletonStyle.subtleBoneColor
        commentsCard.layer.cornerRadius = 12
        skeletonContainer.addSubview(commentsCard)
        skeletonContainer.bringSubviewToFront(commentsLine1)
        skeletonContainer.bringSubviewToFront(commentsLine2)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func layoutSubviews() {
        super.layoutSubviews()
        skeletonContainer.frame = bounds
        let w = bounds.width
        let pad: CGFloat = 12
        let contentW = max(0, w - pad * 2)

        // 16:9 player placeholder pinned at top.
        let playerH = w * 9.0 / 16.0
        playerBox.frame = CGRect(x: 0, y: 0, width: w, height: playerH)

        var y = playerH + 14
        // Title + views/date meta lines.
        titleLine1.frame = CGRect(x: pad, y: y, width: contentW * 0.90, height: 16)
        y += 23
        titleLine2.frame = CGRect(x: pad, y: y, width: contentW * 0.58, height: 16)
        y += 25
        metaLine.frame = CGRect(x: pad, y: y, width: contentW * 0.44, height: 12)
        y += 26

        // Channel avatar + name + subscribe pill.
        let avatarSize: CGFloat = 34
        avatarCircle.frame = CGRect(x: pad, y: y, width: avatarSize, height: avatarSize)
        avatarCircle.layer.cornerRadius = avatarSize / 2
        let subW: CGFloat = 92
        subscribePill.frame = CGRect(x: w - pad - subW, y: y + 1, width: subW, height: 32)
        let chanX = pad + avatarSize + 10
        let chanW = max(0, subscribePill.frame.minX - chanX - 12)
        channelLine.frame = CGRect(x: chanX, y: y + 10, width: min(chanW, contentW * 0.42), height: 14)
        y += avatarSize + 16

        // Action chips row.
        let pillWidths: [CGFloat] = [96, 76, 78, 72]
        var px = pad
        for (pill, pw) in zip(actionPills, pillWidths) {
            let clamped = min(pw, max(0, w - pad - px))
            pill.frame = CGRect(x: px, y: y, width: clamped, height: 32)
            pill.isHidden = clamped < 36
            px += pw + 8
        }
        y += 32 + 16

        // Comments preview card.
        commentsCard.frame = CGRect(x: pad, y: y, width: contentW, height: 68)
        commentsLine1.frame = CGRect(x: pad + 12, y: y + 16, width: contentW * 0.32, height: 12)
        commentsLine2.frame = CGRect(x: pad + 12, y: y + 38, width: contentW * 0.72, height: 12)
        y += 68 + 18

        // Up-next video list placeholders.
        let thumbW = contentW
        let thumbH = thumbW * 9.0 / 16.0
        upNextThumb1.frame = CGRect(x: pad, y: y, width: thumbW, height: thumbH)
        y += thumbH + 10
        upNextTitle1a.frame = CGRect(x: pad, y: y, width: contentW * 0.80, height: 14)
        y += 20
        upNextTitle1b.frame = CGRect(x: pad, y: y, width: contentW * 0.48, height: 12)
        y += 26

        upNextThumb2.frame = CGRect(x: pad, y: y, width: thumbW, height: thumbH)
        y += thumbH + 10
        upNextTitle2a.frame = CGRect(x: pad, y: y, width: contentW * 0.74, height: 14)
        y += 20
        upNextTitle2b.frame = CGRect(x: pad, y: y, width: contentW * 0.42, height: 12)
    }

    func configure(title: String?, thumbnailURL: URL?) {
        // Intentionally ignore tapped thumbnail/title metadata: the watch-page skeleton
        // avoids zoomed-in portrait crops and scraped duration badges during load.
        setNeedsLayout()
    }

    func beginLoading() {
        SkeletonStyle.startPulse(on: skeletonContainer.layer)
    }

    func endLoading() {
        SkeletonStyle.stopPulse(on: skeletonContainer.layer)
    }
}

/// Root view hosting the browse web view (always on home) and, above it, the watch web view
/// (full-screen or resized to the miniplayer card). Layout is driven by `BrowserController`.
final class BrowserRootView: UIView {
    var onLayout: (() -> Void)?
    override func layoutSubviews() {
        super.layoutSubviews()
        onLayout?()
    }
}

/// Owns the two Stage 2 web views and routes navigation/playback between them:
///  - `webView` (browse): stays on m.youtube.com browsing pages. Taps on /watch links are
///    intercepted by watch-router.js and reported as `openWatch`, so browse is never navigated.
///  - `watchWebView`: prewarmed as a hidden home shell after browse settles (when policy allows),
///    otherwise hard-loaded on its first video, and retained (hidden and suspended) after
///    dismiss. Later opens navigate inside the existing YouTube document via
///    `watch-lifecycle.js` and a native loading cover gates the reveal. It is presented
///    full-screen over browse, or resized by Swift to the miniplayer card frame. Expanding,
///    collapsing and dismissing never navigate or destroy the retained document (unless a
///    memory warning releases it).
@MainActor
final class BrowserController: NSObject {
    static let startURL = URL(string: "https://m.youtube.com/")!
    private static let allowedSchemes: Set<String> = ["http", "https", "about", "blob", "data"]

    let rootView = BrowserRootView()
    /// Browse web view (home/search/channel...). Kept for compatibility with BrowserModel.
    let webView: WKWebView
    private(set) var watchWebView: WKWebView?
    /// How far the browse web view reaches up under the status bar.
    private var browseTopInset: CGFloat = 0
    private let browseTopView = BrowseTopView()
    /// Black above a full-screen video, where the browse web view would otherwise show.
    private let topStrip = UIView()

    enum WatchPresentation { case hidden, fullscreen, miniplayer }
    private(set) var watchPresentation: WatchPresentation = .hidden {
        didSet {
            guard watchPresentation != oldValue else { return }
            let usesCard = watchPresentation == .miniplayer || oldValue == .miniplayer
            updateTopStrip(duration: usesCard && watchPresentation != .hidden ? 0.24 : 0)
            if watchPresentation != .miniplayer { endCardDrag() }
            cardPan?.isEnabled = watchPresentation == .miniplayer
            updatePageIdle()
        }
    }

    /// The corner the miniplayer card rests in, kept across app restarts.
    enum MiniplayerCorner: String { case topLeft, topRight, bottomLeft, bottomRight }
    private static let miniplayerCornerKey = "onlyu.miniplayerCorner"
    private(set) var miniplayerCorner = UserDefaults.standard.string(forKey: BrowserController.miniplayerCornerKey)
        .flatMap(MiniplayerCorner.init(rawValue:)) ?? .bottomRight {
        didSet { UserDefaults.standard.set(miniplayerCorner.rawValue, forKey: Self.miniplayerCornerKey) }
    }
    /// Drags the card between corners; enabled only in `.miniplayer`.
    private var cardPan: UIPanGestureRecognizer?
    private var isDraggingCard = false
    private var cardDragStartFrame = CGRect.zero
    private var cardDragRootSize = CGSize.zero
    private var currentWatchVideoId: String?
    /// Bumped to drop an earlier "shrink for this tab" wait.
    private var cardRequestSerial = 0
    private var ruleList: WKContentRuleList?

    /// One in-flight native watch request. The JS lifecycle echoes `token` on every readiness
    /// stage, so stale events from a cancelled/replaced navigation can never reveal a cover.
    private final class PendingWatchRequest {
        let token: String
        let videoId: String
        let url: URL
        let source: String
        /// Without a loading cover the page's audio is never gated.
        let covered: Bool
        /// Stays in the miniplayer while the next video loads.
        let keepsCard: Bool
        /// The page left card mode during this request and has to be put back.
        var lostCard = false
        let startedAt = Date()
        var hardLoaded = false
        var attached = false
        var routeAt: Date?
        var uiAt: Date?
        var playingAt: Date?
        var frameAt: Date?
        var didReveal = false
        /// The native player is bringing the audio, so the page stays muted until the reveal.
        var muted = false
        /// The 6 s cap (or a failed load) came while the cover waited for the native player.
        var capReached = false
        /// The document load was repeated because YouTube's app part never started.
        var bootRetried = false
        /// Reveal checks scheduled for an earlier load are ignored.
        var loadAttempt = 0

        init(token: String, videoId: String, url: URL, source: String, covered: Bool, keepsCard: Bool) {
            self.token = token
            self.videoId = videoId
            self.url = url
            self.source = source
            self.covered = covered
            self.keepsCard = keepsCard
        }
    }

    /// The watch web view is retained after dismiss (hidden behind browse) and its document is
    /// kept warm. `watchDocumentReady`/`watchSpaReady` mean lifecycle JS confirmed the router is
    /// usable for a same-document navigation; otherwise native falls back to a hard load.
    private var watchDocumentReady = false
    private var watchSpaReady = false
    private var pendingWatch: PendingWatchRequest?
    private var watchRequestSerial = 0
    private var watchCover: WatchLoadingCoverView?

    /// Tracks a hard navigation from native. The old document's delayed `watchShell` message
    /// must not be mistaken for the newly loading document's readiness, so shell events are
    /// ignored from load() until the new document commits.
    private var watchHardLoadPendingCommit = false
    /// Set when the page-level SPA router falls back to a `location.href` hard navigation
    /// (which native cannot capture as a WKNavigation).
    private var watchFallbackNavigationPending = false
    /// Navigation handles returned by `WKWebView.load` for the prewarm shell and the current
    /// hard-loaded target, kept separate so a late cancelled prewarm commit/failure can never
    /// reset or reveal a target watch request.
    private var prewarmNavigation: WKNavigation?
    private var targetNavigation: WKNavigation?

    /// Pull-to-refresh on Home: attached to the browse scroll view only while Home is showing.
    private let homeRefreshControl = UIRefreshControl()
    private var homeURLObservation: NSKeyValueObservation?
    /// A load of Home behind the loading cover: app launch or a pull.
    private final class HomeLoad {
        let name: String
        var navigation: WKNavigation?
        init(name: String) { self.name = name }
    }
    /// Set until the feed shows, the load fails or it times out.
    private var homeLoad: HomeLoad?
    private lazy var homeCover = HomeLoadingCoverView()
    private static let homeLoadTimeout: TimeInterval = 10.0
    /// How long a finished page may take to show videos (Home can be empty when signed out).
    private static let homeFeedGrace: TimeInterval = 3.0
    private static let homeFeedPollInterval: TimeInterval = 0.15
    /// True once a video link takes up space on the page.
    private static let homeFeedReadyJS = "(function(){try{var l=document.querySelectorAll('a[href*=\"/watch?\"]');" +
        "for(var i=0;i<l.length;i++){if(l[i].getBoundingClientRect().height>0)return true}}catch(e){}return false})()"

    /// First-open prewarm state machine. Automatic attempt once per launch, on Wi-Fi and
    /// cellular alike, unless Low Data Mode (default) or `ONLYU_WATCH_PREWARM=0` disables it.
    private enum PrewarmState: Equatable {
        case idle
        case scheduled
        case loading
        case ready
        case released
        case failed
        case cancelled(String)
        case disabled
        case skipped(String)

        var diagnosticsText: String {
            switch self {
            case .idle: return "idle"
            case .scheduled: return "scheduled"
            case .loading: return "loading"
            case .ready: return "ready"
            case .released: return "released"
            case .failed: return "failed"
            case .disabled: return "disabled"
            case let .cancelled(reason): return "cancelled (\(reason))"
            case let .skipped(reason): return "skipped (\(reason))"
            }
        }
    }

    private var prewarmState: PrewarmState = .idle {
        didSet { diagnostics.setWatchPrewarmStatus(prewarmState.diagnosticsText) }
    }
    /// True once a user open has taken over the prewarmed view/document, so a later memory
    /// warning is reported as releasing the retained watch view rather than the prewarm shell.
    private var prewarmViewConsumed = false
    private var prewarmStartedAt: Date?
    private var prewarmDelayToken: UUID?
    private var prewarmTimeoutToken: UUID?
    private var prewarmMonitorID: UUID?
    private var prewarmPathMonitor: NWPathMonitor?
    private var prewarmNetworkKind = "wifi"
    private var prewarmNetworkSatisfied = false
    private var prewarmNetworkConstrained = false
    private var prewarmPolicyReceived = false

    private static let prewarmDelay: TimeInterval = 1.7
    private static let prewarmTimeout: TimeInterval = 10.0

    /// `ONLYU_WATCH_PREWARM=0` always disables prewarm; `=1` forces it whenever the network is
    /// satisfied, even in Low Data Mode. Unset uses the automatic policy.
    private var prewarmOverride: Bool? {
        guard let raw = ProcessInfo.processInfo.environment["ONLYU_WATCH_PREWARM"] else { return nil }
        if raw == "0" { return false }
        if raw == "1" { return true }
        return nil
    }

    /// Set by `BrowserModel`: presents the hidden diagnostics sheet.
    var onHiddenDiagnosticsGesture: (() -> Void)?
    /// Set by `BrowserModel`: a player event (`playing`, `paused`, `ended`, `videoChanged`, …)
    /// was reported by `queue-bridge.js`.
    var onPlayerEvent: ((PlayerEvent) -> Void)?
    /// Set by `BrowserModel`: the user tapped "Play next in queue" / "Play last in queue".
    var onQueueAdd: ((QueueCommand) -> Void)?
    /// Set by `BrowserModel`: the user opened a video outside the queue panel.
    var onUserOpen: ((QueueVideo) -> Void)?
    /// Set by `BrowserModel`: the watch view was closed.
    var onWatchClosed: (() -> Void)?
    /// Set by `BrowserModel`: selected tab + avatar URL changed in the browse view.
    var onTabState: ((String?, String?) -> Void)?

    private let diagnostics: DiagnosticsStore
    private let scriptLoader = ScriptLoader()
    private var backgroundKeeper: BackgroundPlaybackKeeper!
    private var nativeAudioHandoff: NativeAudioHandoff!
    private let nowPlaying = NowPlayingCenter()
    /// Set by `BrowserModel`: lock screen next / previous for the queue. False means the
    /// queue has nothing to move to.
    var onQueueNext: (() -> Bool)?
    /// Set by `BrowserModel`: what `onQueueNext` would play, for full screen's thumbnail.
    var onQueuePeek: (() -> String?)?
    var onQueuePrevious: ((Double) -> Bool)?
    private var nativeVideoSpike: NativeVideoSpike!
    private var nativePlayer: NativePlayer!
    #if ONLYU_NATIVE_VIDEO_SPIKE
    private var highResTest: NativeHighResTest!
    private var highResPlayback: NativeHighResPlayback!
    #endif
    /// Set by `BrowserModel`: whether a video ending now moves the queue on.
    var onQueueWillAdvance: ((String) -> Bool)?

    init(diagnostics: DiagnosticsStore) {
        self.diagnostics = diagnostics
        let configuration = WebViewConfigurationBuilder.makeConfiguration(scriptLoader: scriptLoader, role: "browse")
        let webView = WKWebView(frame: .zero, configuration: configuration)
        self.webView = webView
        super.init()

        // Background playback targets whichever web view currently owns the player.
        // Only the watch page hands audio to native, so its messages always go to that view:
        // `activePlaybackWebView` is already the browse view while a video is being closed.
        nativeAudioHandoff = NativeAudioHandoff(
            webViewProvider: { [weak self] in self?.watchWebView },
            diagnostics: diagnostics,
            nowPlaying: nowPlaying
        )
        backgroundKeeper = BackgroundPlaybackKeeper(
            webViewProvider: { [weak self] in self?.activePlaybackWebView },
            diagnostics: diagnostics,
            nativeHandoff: nativeAudioHandoff,
            nowPlaying: nowPlaying,
            pauseGuard: BackgroundPauseGuard(
                webViewProvider: { [weak self] in self?.activePlaybackWebView },
                diagnostics: diagnostics
            )
        )
        nativePlayer = NativePlayer(
            webViewProvider: { [weak self] in self?.watchWebView },
            diagnostics: diagnostics,
            nowPlaying: nowPlaying
        )
        nativePlayer.onActivate = { [weak self] in
            self?.nativeAudioHandoff.stop()
            self?.backgroundKeeper.yieldToNative()
        }
        nativePlayer.onBackgroundExit = { [weak self] in self?.backgroundKeeper.takeOverFromNative() }
        nativePlayer.onEnded = { [weak self] event in self?.nativeVideoEnded(event) }
        nativePlayer.onMinimise = { [weak self] in self?.collapseWatchToMiniplayer() }
        nativePlayer.onPlaying = { [weak self] event in self?.onPlayerEvent?(event) }
        nativePlayer.onStartResolved = { [weak self] in self?.maybeRevealWatch(force: false) }
        nativePlayer.isCardShown = { [weak self] in self?.watchPresentation == .miniplayer }
        nativePlayer.onCardExpand = { [weak self] in self?.expandWatch(source: "native-card") }
        nativePlayer.onCardClose = { [weak self] in self?.dismissWatch(source: "miniplayer-close") }
        nativePlayer.onCardLost = { [weak self] in
            guard let self else { return }
            self.restoreMiniplayerCard(token: "w\(self.watchRequestSerial)")
        }
        nativePlayer.onUseWeb = { [weak self] videoId, time, rate, playing in
            self?.resumeWeb(videoId: videoId, time: time, rate: rate, playing: playing)
        }
        nativePlayer.onNext = { [weak self] in self?.remoteNext() }
        nativePlayer.onPrevious = { [weak self] position in self?.remotePrevious(position: position) }
        nativePlayer.queuedNext = { [weak self] in self?.onQueuePeek?() }
        nativePlayer.onRestoreFromPiP = { [weak self] in self?.expandWatch(source: "pip-restore") }
        backgroundKeeper.isNativeVideoActive = { [weak self] in self?.nativePlayer.ownsPlayback == true }
        nativeVideoSpike = NativeVideoSpike(
            webViewProvider: { [weak self] in self?.watchWebView },
            diagnostics: diagnostics
        )
        nativeVideoSpike.onOverlayChange = { [weak self] active in
            self?.nativeVideoOverlayChanged(active)
        }
        #if ONLYU_NATIVE_VIDEO_SPIKE
        NativeHighResTest.registerDecoder()
        highResTest = NativeHighResTest(
            webViewProvider: { [weak self] in self?.watchWebView },
            presentation: { [weak self] in self.map { "\($0.watchPresentation)" } ?? "-" },
            diagnostics: diagnostics
        )
        highResPlayback = NativeHighResPlayback(webViewProvider: { [weak self] in self?.watchWebView },
                                                player: nativePlayer, tap: highResTest, diagnostics: diagnostics)
        runHighResTestAtLaunch()
        #endif

        let controller = configuration.userContentController
        controller.add(WeakScriptMessageHandler(self), name: WebViewConfigurationBuilder.bridgeName)
        configure(webView, role: "browse")
        installHomeRefresh()

        rootView.backgroundColor = .black
        webView.frame = rootView.bounds
        rootView.addSubview(webView)
        webView.addSubview(browseTopView)
        topStrip.backgroundColor = .black
        topStrip.alpha = 0
        topStrip.isUserInteractionEnabled = false
        rootView.addSubview(topStrip)
        rootView.onLayout = { [weak self] in self?.layoutWebViews() }

        nowPlaying.onNext = { [weak self] in self?.remoteNext() }
        nowPlaying.onPrevious = { [weak self] position in self?.remotePrevious(position: position) }

        installHiddenDiagnosticsGesture()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleMemoryWarning),
            name: UIApplication.didReceiveMemoryWarningNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAppDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        beginHomeLoad(HomeLoad(name: "launch"), animated: false)
        loadStartPage()
    }

    /// The web view that currently owns playback: the watch web view only while it is presented
    /// (full-screen or miniplayer); when dismissed it is retained but silent, so browse owns
    /// lifecycle/background operations.
    var activePlaybackWebView: WKWebView {
        guard watchPresentation != .hidden, let watchWebView else { return webView }
        return watchWebView
    }

    /// Rests the repeating script timers of a web view nobody can see (page-idle.js): Home
    /// under a fullscreen video, and the video page while no video is shown.
    private func updatePageIdle() {
        setPageIdle(webView, watchPresentation == .fullscreen)
        if let watchWebView { setPageIdle(watchWebView, watchPresentation == .hidden) }
    }

    private func setPageIdle(_ target: WKWebView, _ idle: Bool) {
        target.evaluateJavaScript("(function(){try{if(window.__onlyuPage)window.__onlyuPage.setIdle(\(idle));}catch(e){}})()", completionHandler: nil)
    }

    @objc private func handleMemoryWarning() {
        if prewarmState == .scheduled {
            cancelPrewarm(reason: "memory-warning")
            return
        }
        guard watchPresentation == .hidden, watchWebView != nil else { return }
        releaseRetainedWatchView(reason: "memory-warning")
    }

    @objc private func handleAppDidEnterBackground() {
        if prewarmState == .scheduled {
            cancelPrewarm(reason: "background")
        }
    }

    /// Frees the hidden watch document under memory pressure. The next open cold-loads again.
    /// Also handles a prewarm-only hidden shell (no video open yet).
    private func releaseRetainedWatchView(reason: String) {
        guard let wv = watchWebView, watchPresentation == .hidden else { return }
        let prewarmOnly = !prewarmViewConsumed && currentWatchVideoId == nil &&
            (prewarmState == .loading || prewarmState == .ready)
        cancelPendingWatch()
        stopPrewarmTimersAndMonitor()
        watchCover?.endLoading()
        watchCover?.removeFromSuperview()
        wv.evaluateJavaScript("(function(){try{if(window.__onlyuWatch&&window.__onlyuWatch.suspend)window.__onlyuWatch.suspend();}catch(e){}})()", completionHandler: nil)
        wv.stopLoading()
        wv.removeFromSuperview()
        watchWebView = nil
        currentWatchVideoId = nil
        watchDocumentReady = false
        watchSpaReady = false
        watchHardLoadPendingCommit = false
        watchFallbackNavigationPending = false
        prewarmNavigation = nil
        targetNavigation = nil
        if prewarmOnly {
            prewarmState = .released
            diagnostics.appendLog(script: "watch", level: "info", message: "released prewarm shell (\(reason))")
        } else {
            if prewarmState == .ready || prewarmState == .loading {
                prewarmState = .released
            }
            diagnostics.appendLog(script: "watch", level: "info", message: "released retained watch view (\(reason))")
        }
    }

    private func configure(_ wv: WKWebView, role: String) {
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = (role == "browse")
        wv.isOpaque = false
        wv.backgroundColor = .black
        wv.scrollView.backgroundColor = .black
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.overrideUserInterfaceStyle = .dark
        #if DEBUG
        if #available(iOS 16.4, *) { wv.isInspectable = true }
        #endif
    }

    // MARK: - Home pull-to-refresh

    private func installHomeRefresh() {
        // Only the gesture is used; `homeCover` shows the progress.
        homeRefreshControl.tintColor = .clear
        // The area a pull uncovers matches the page, not a black band.
        webView.scrollView.backgroundColor = SkeletonStyle.surfaceColor
        homeRefreshControl.addTarget(self, action: #selector(handleHomeRefresh), for: .valueChanged)
        // KVO on `url` also follows YouTube's in-page navigation.
        homeURLObservation = webView.observe(\.url, options: [.initial, .new]) { [weak self] _, _ in
            self?.updateHomeRefreshAvailability()
            self?.layoutBrowseWebView()
        }
    }

    /// Home only. A `#fragment` means a menu is open (`#bottom-sheet`), where a pull must not reload.
    private func updateHomeRefreshAvailability() {
        let url = webView.url
        let onHome = url?.host == "m.youtube.com" && (url?.path == "/" || url?.path == "")
            && url?.fragment == nil
        // There is no URL yet at launch.
        if url != nil, !onHome { endHomeLoad(reason: "left home") }
        let control = onHome ? homeRefreshControl : nil
        guard webView.scrollView.refreshControl !== control else { return }
        webView.scrollView.refreshControl = control
    }

    @objc private func handleHomeRefresh() {
        let load = HomeLoad(name: "refresh")
        beginHomeLoad(load, animated: true)
        homeRefreshControl.endRefreshing()
        trackHomeLoad(load, navigation: webView.reload())
    }

    /// Shows the loading cover. It sits inside the browse web view, so a video stays above it.
    private func beginHomeLoad(_ load: HomeLoad, animated: Bool) {
        homeLoad = load
        diagnostics.appendLog(script: "web", level: "info", message: "home \(load.name) started")
        homeCover.layer.removeAllAnimations()
        if homeCover.superview == nil {
            homeCover.alpha = 0
            homeCover.frame = webView.bounds
            homeCover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            webView.addSubview(homeCover)
        }
        homeCover.beginLoading()
        UIView.animate(withDuration: animated ? 0.15 : 0) { self.homeCover.alpha = 1 }
    }

    private func trackHomeLoad(_ load: HomeLoad, navigation: WKNavigation?) {
        guard homeLoad === load else { return }
        guard let navigation else {
            endHomeLoad(reason: "no navigation")
            return
        }
        load.navigation = navigation
        endHomeLoad(load, after: Self.homeLoadTimeout, reason: "timeout")
    }

    private func endHomeLoad(_ load: HomeLoad, after delay: TimeInterval, reason: String) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self, self.homeLoad === load else { return }
            self.endHomeLoad(reason: reason)
        }
    }

    /// Waits for videos to show: the page can finish loading before YouTube draws the feed.
    private func pollHomeFeed(_ load: HomeLoad) {
        guard homeLoad === load else { return }
        webView.evaluateJavaScript(Self.homeFeedReadyJS) { [weak self] result, _ in
            guard let self, self.homeLoad === load else { return }
            if (result as? Bool) == true {
                self.endHomeLoad(reason: "feed ready")
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.homeFeedPollInterval) { [weak self] in
                self?.pollHomeFeed(load)
            }
        }
    }

    private func endHomeLoad(reason: String) {
        guard let load = homeLoad else { return }
        homeLoad = nil
        diagnostics.appendLog(script: "web", level: "info", message: "home \(load.name) ended (\(reason))")
        UIView.animate(withDuration: 0.2, delay: 0, options: .beginFromCurrentState) {
            self.homeCover.alpha = 0
        } completion: { [weak self] _ in
            // A new load may have started during the fade.
            guard let self, self.homeLoad == nil else { return }
            self.homeCover.endLoading()
            self.homeCover.removeFromSuperview()
        }
    }

    /// The tracked load `navigation` belongs to, if any.
    private func homeLoad(for navigation: WKNavigation?) -> HomeLoad? {
        guard let load = homeLoad, let pending = load.navigation, navigation === pending else { return nil }
        return load
    }

    /// Compiles/loads the ad-blocking rule list first, then loads YouTube's mobile web client.
    private func loadStartPage() {
        ContentRuleStore.load { [weak self] ruleList, ruleCount in
            Task { @MainActor in
                guard let self else { return }
                if let ruleList {
                    self.ruleList = ruleList
                    self.webView.configuration.userContentController.add(ruleList)
                    self.diagnostics.setContentRules(.active(ruleCount: ruleCount))
                } else {
                    self.diagnostics.setContentRules(.failed)
                }
                let navigation = self.webView.load(URLRequest(url: Self.startURL))
                if let load = self.homeLoad { self.trackHomeLoad(load, navigation: navigation) }
            }
        }
    }

    // MARK: Watch web view lifecycle

    static func videoId(from url: URL) -> String? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let value = components.queryItems?.first(where: { $0.name == "v" })?.value,
              isValidVideoId(value) else { return nil }
        return value
    }

    private func ensureWatchWebView() -> WKWebView {
        if let existing = watchWebView { return existing }
        let configuration = WebViewConfigurationBuilder.makeConfiguration(scriptLoader: scriptLoader, role: "watch")
        configuration.userContentController.add(WeakScriptMessageHandler(self), name: WebViewConfigurationBuilder.bridgeName)
        #if ONLYU_NATIVE_VIDEO_SPIKE
        configuration.userContentController.add(WeakScriptMessageHandler(highResTest), name: NativeHighResTest.tapHandlerName)
        #endif
        if let ruleList { configuration.userContentController.add(ruleList) }
        let wv = WKWebView(frame: rootView.bounds, configuration: configuration)
        configure(wv, role: "watch")
        // Opaque black card surface: nothing from the browse web view must show through.
        wv.isOpaque = true
        wv.backgroundColor = .black
        wv.scrollView.isOpaque = true
        wv.scrollView.backgroundColor = .black
        wv.layer.masksToBounds = true
        wv.layer.cornerRadius = 0
        wv.layer.cornerCurve = .continuous
        watchWebView = wv
        rootView.addSubview(wv)
        attachWatchGestures(wv)
        return wv
    }

    private func attachWatchGestures(_ wv: WKWebView) {
        let edge = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(handleWatchEdgePan(_:)))
        edge.edges = .left
        edge.cancelsTouchesInView = false
        edge.delegate = self
        wv.addGestureRecognizer(edge)

        let pan = UIPanGestureRecognizer(target: self, action: #selector(handleCardPan(_:)))
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = true
        pan.delegate = self
        pan.isEnabled = watchPresentation == .miniplayer
        wv.addGestureRecognizer(pan)
        // The page must not scroll under a card drag.
        wv.scrollView.panGestureRecognizer.require(toFail: pan)
        cardPan = pan
    }

    @objc private func handleCardPan(_ recognizer: UIPanGestureRecognizer) {
        guard let wv = watchWebView, watchPresentation == .miniplayer else { return }
        switch recognizer.state {
        case .began:
            // Grabbed mid-animation: start from what is on screen.
            let frame = wv.layer.presentation()?.frame ?? wv.frame
            wv.layer.removeAllAnimations()
            wv.frame = frame
            wv.layer.cornerRadius = Self.miniplayerCornerRadius
            cardDragStartFrame = frame
            cardDragRootSize = rootView.bounds.size
            isDraggingCard = true
            setPageDragging(true)
        case .changed:
            guard isDraggingCard else { return }
            let translation = recognizer.translation(in: rootView)
            let bounds = rootView.bounds
            var frame = cardDragStartFrame.offsetBy(dx: translation.x, dy: translation.y)
            frame.origin.x = min(max(frame.origin.x, bounds.minX), bounds.maxX - frame.width)
            frame.origin.y = min(max(frame.origin.y, bounds.minY), bounds.maxY - frame.height)
            wv.frame = frame
        case .ended:
            guard isDraggingCard else { return }
            // Where a flick would carry the centre, as with scroll deceleration.
            let velocity = recognizer.velocity(in: rootView)
            let carry: CGFloat = 0.099
            let x = wv.frame.midX + velocity.x * carry
            let y = wv.frame.midY + velocity.y * carry
            if y < rootView.bounds.midY {
                miniplayerCorner = x < rootView.bounds.midX ? .topLeft : .topRight
            } else {
                miniplayerCorner = x < rootView.bounds.midX ? .bottomLeft : .bottomRight
            }
            endCardDrag()
            springCardToCorner(wv)
            diagnostics.appendLog(script: "watch", level: "info", message: "miniplayer moved to \(miniplayerCorner.rawValue)")
        case .cancelled, .failed:
            guard isDraggingCard else { return }
            endCardDrag()
            springCardToCorner(wv)
        default:
            break
        }
    }

    private func endCardDrag() {
        guard isDraggingCard else { return }
        isDraggingCard = false
        setPageDragging(false)
    }

    /// The card moves with the finger, so the page needs telling that this is not a tap.
    private func setPageDragging(_ dragging: Bool) {
        watchWebView?.evaluateJavaScript("(function(){try{var m=window.__onlyuMini;if(m&&m.setDragging)m.setDragging(\(dragging));}catch(e){}})()", completionHandler: nil)
    }

    private func springCardToCorner(_ wv: WKWebView) {
        let target = miniplayerCardFrame()
        UIView.animate(
            withDuration: 0.35,
            delay: 0,
            usingSpringWithDamping: 0.82,
            initialSpringVelocity: 0,
            options: [.allowUserInteraction, .beginFromCurrentState],
            animations: { wv.frame = target }
        )
    }

    @objc private func handleWatchEdgePan(_ recognizer: UIScreenEdgePanGestureRecognizer) {
        guard recognizer.state == .ended else { return }
        let translation = recognizer.translation(in: rootView)
        guard translation.x > 40, watchPresentation == .fullscreen else { return }
        dismissWatch(source: "edge-back")
    }

    /// Opens a video in the watch web view and presents it full-screen over the untouched
    /// browse web view. A ready prewarm (or retained document) SPA-navigates; a cancelled
    /// prewarm or cold open hard-loads the document. A native cover is shown until the
    /// lifecycle probe reports the page is ready to reveal.
    ///
    /// `keepsView` is for queue auto-advance: the miniplayer stays a miniplayer, and off screen
    /// there is no cover, because its fade (which releases the audio) doesn't run there.
    func openWatch(videoId: String,
                   href: String? = nil,
                   title: String? = nil,
                   thumbnailURL: String? = nil,
                   source: String = "browse",
                   keepsView: Bool = false) {
        guard Self.isValidVideoId(videoId) else { return }
        nativeVideoSpike?.stop(restoreWeb: false, log: "open-watch")
        if source != Self.queueSource, currentWatchVideoId == videoId, watchPresentation == .miniplayer,
           pendingWatch == nil {
            expandWatch(source: "reopen-\(source)")
            return
        }
        // The queue playing the same video again: the native player just starts over.
        if source == Self.queueSource, nativePlayer.isActive, nativePlayer.videoId == videoId {
            nativePlayer.remoteRestart()
            if !keepsView { expandWatch(source: "queue-repeat") }
            return
        }
        nativePlayer.clearFailure()
        let swaps = nativePlayer.policy.swapsInPlace(nativeActive: nativePlayer.isActive, keepsView: keepsView,
                                                     enabled: NativePlayer.alwaysNative)
            && nativePlayer.videoId != videoId
        if swaps {
            nativePlayer.switchTo(videoId: videoId)
        } else {
            // The same video again carries on in the web player.
            nativePlayer.exit(reason: "open-\(source)", resume: nativePlayer.videoId == videoId ? .current : .none)
            nativePlayer.videoOpened()
        }
        if source != Self.queueSource {
            onUserOpen?(QueueVideo(videoId: videoId, title: title, thumbnailURL: thumbnailURL.flatMap { URL(string: $0) }))
        }
        let prewarmAtOpen = prewarmState.diagnosticsText
        handlePrewarmUserOpen()
        if !keepsView { cardRequestSerial += 1 }
        // The queue and the lock screen change video without leaving the current view. The page
        // is only prepared to play it if native won't.
        if keepsView, !swaps, !NativePlayer.alwaysNative { backgroundKeeper.willSwitchVideo() }
        let url: URL
        if let href, href.hasPrefix("/watch"),
           let built = URL(string: href, relativeTo: URL(string: "https://m.youtube.com"))?.absoluteURL {
            url = built
        } else {
            url = URL(string: "https://m.youtube.com/watch?v=\(videoId)")!
        }
        let wv = ensureWatchWebView()
        currentWatchVideoId = videoId
        diagnostics.appendLog(script: "watch", level: "info", message: "open \(videoId) (\(source); prewarm=\(prewarmAtOpen))")
        // Home previews must not keep playing under the watch view: stop them BEFORE the watch
        // page starts loading, including videos inside shadow roots / preview custom elements,
        // and re-check briefly in case YouTube resumes or re-creates a preview.
        stopBrowsePlayback(reason: "pre-watch")
        stopBrowsePlayback(reason: "pre-watch+400ms", delay: 0.4)
        stopBrowsePlayback(reason: "pre-watch+1200ms", delay: 1.2)
        let keepsCard = keepsView && watchPresentation == .miniplayer
        let resetMiniplayer = watchPresentation == .miniplayer && !keepsCard
        let covered = !swaps && !keepsCard && !(keepsView && UIApplication.shared.applicationState != .active)
        if !keepsCard { presentWatchFullscreen(animated: watchPresentation != .hidden) }
        // Before the page navigates, so that a held one never plays the video.
        if !swaps { nativePlayer.autoStart(videoId: videoId, held: !covered) }
        beginWatchRequest(wv: wv,
                          videoId: videoId,
                          url: url,
                          title: title,
                          thumbnailURL: thumbnailURL.flatMap { URL(string: $0) },
                          resetMiniplayer: resetMiniplayer,
                          covered: covered,
                          keepsCard: keepsCard && !swaps,
                          muted: swaps,
                          source: source)
    }

    // MARK: First-open watch prewarm

    /// A user open suppresses/consumes prewarm immediately: a scheduled timer is cancelled,
    /// a loading home shell is cancelled so the coordinator hard-loads the target in the same
    /// web view, and a ready shell is marked consumed (the coordinator SPA-navigates it).
    private func handlePrewarmUserOpen() {
        switch prewarmState {
        case .idle:
            prewarmState = .cancelled("user-open")
            diagnostics.appendLog(script: "watch", level: "info", message: "prewarm cancelled (user-open)")
        case .scheduled, .loading:
            cancelPrewarm(reason: "user-open")
            prewarmViewConsumed = true
        case .ready:
            prewarmViewConsumed = true
        case .released, .failed, .cancelled, .disabled, .skipped:
            break
        }
    }

    /// Triggered from the browse web view's `didFinish` only. One automatic attempt per
    /// launch: any state other than `idle` is terminal for prewarm.
    private func schedulePrewarmAttempt() {
        guard prewarmState == .idle else { return }
        if let override = prewarmOverride, !override {
            skipPrewarm(reason: "disabled")
            return
        }
        guard UIApplication.shared.applicationState == .active else {
            skipPrewarm(reason: "background")
            return
        }
        prewarmPolicyReceived = false
        prewarmNetworkSatisfied = false
        prewarmNetworkConstrained = false
        let monitor = NWPathMonitor()
        let id = UUID()
        prewarmMonitorID = id
        prewarmPathMonitor = monitor
        monitor.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async {
                guard let self, self.prewarmMonitorID == id else { return }
                if !self.prewarmPolicyReceived {
                    self.prewarmPolicyReceived = true
                    self.evaluatePrewarmPolicy(path: path)
                } else {
                    self.handlePrewarmPathChange(path: path)
                }
            }
        }
        monitor.start(queue: DispatchQueue(label: "Onlyu.watch-prewarm.path"))
    }

    private func evaluatePrewarmPolicy(path: NWPath) {
        guard prewarmState == .idle else {
            stopPrewarmMonitor()
            return
        }
        guard UIApplication.shared.applicationState == .active else {
            skipPrewarm(reason: "background")
            return
        }
        guard path.status == .satisfied else {
            skipPrewarm(reason: "offline")
            return
        }
        let constrained = path.isConstrained
        if constrained, prewarmOverride != true {
            skipPrewarm(reason: "low-data-mode")
            return
        }
        prewarmNetworkSatisfied = true
        prewarmNetworkConstrained = constrained
        prewarmNetworkKind = Self.prewarmNetworkKind(path)
        prewarmState = .scheduled
        let delayText = String(format: "%.1f", Self.prewarmDelay)
        diagnostics.appendLog(
            script: "watch",
            level: "info",
            message: "prewarm scheduled (delay=\(delayText)s, network=\(prewarmNetworkKind), constrained=\(constrained ? 1 : 0))"
        )
        let token = UUID()
        prewarmDelayToken = token
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.prewarmDelay) { [weak self] in
            guard let self, self.prewarmDelayToken == token else { return }
            self.prewarmDelayToken = nil
            self.startPrewarmIfStillValid()
        }
    }

    private func handlePrewarmPathChange(path: NWPath) {
        prewarmNetworkSatisfied = path.status == .satisfied
        prewarmNetworkConstrained = path.isConstrained
        prewarmNetworkKind = Self.prewarmNetworkKind(path)
        switch prewarmState {
        case .scheduled:
            if path.status != .satisfied {
                skipPrewarm(reason: "offline")
            } else if path.isConstrained, prewarmOverride != true {
                skipPrewarm(reason: "low-data-mode")
            }
        case .loading:
            if path.status != .satisfied {
                failPrewarm(reason: "offline")
            }
        default:
            break
        }
    }

    private static func prewarmNetworkKind(_ path: NWPath) -> String {
        if path.usesInterfaceType(.cellular) { return "cellular" }
        if path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet) { return "wifi" }
        return "other"
    }

    private func startPrewarmIfStillValid() {
        guard prewarmState == .scheduled else { return }
        guard UIApplication.shared.applicationState == .active else {
            cancelPrewarm(reason: "background")
            return
        }
        guard prewarmNetworkSatisfied else {
            skipPrewarm(reason: "offline")
            return
        }
        if prewarmNetworkConstrained, prewarmOverride != true {
            skipPrewarm(reason: "low-data-mode")
            return
        }
        let wv = ensureWatchWebView()
        // Place the hidden shell below the opaque browse view: it stays a real, full-size
        // viewport for YouTube's router/layout but is completely covered by browse.
        if wv.superview === rootView {
            rootView.insertSubview(wv, belowSubview: webView)
        }
        wv.frame = rootView.bounds
        watchPresentation = .hidden
        currentWatchVideoId = nil
        watchDocumentReady = false
        watchSpaReady = false
        watchHardLoadPendingCommit = false
        watchFallbackNavigationPending = false
        prewarmViewConsumed = false
        prewarmStartedAt = Date()
        prewarmState = .loading
        diagnostics.appendLog(script: "watch", level: "info", message: "prewarm start (home shell)")
        prewarmNavigation = wv.load(URLRequest(url: Self.startURL))
        let token = UUID()
        prewarmTimeoutToken = token
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.prewarmTimeout) { [weak self] in
            guard let self, self.prewarmTimeoutToken == token, self.prewarmState == .loading else { return }
            self.prewarmTimeoutToken = nil
            let elapsed = Int(Date().timeIntervalSince(self.prewarmStartedAt ?? Date()) * 1000)
            self.diagnostics.appendLog(script: "watch", level: "warn", message: "prewarm timeout in \(elapsed)ms")
            self.failPrewarm(reason: "timeout")
        }
    }

    private func cancelPrewarm(reason: String) {
        guard prewarmState == .scheduled || prewarmState == .loading else { return }
        stopPrewarmTimersAndMonitor()
        prewarmState = .cancelled(reason)
        diagnostics.appendLog(script: "watch", level: "info", message: "prewarm cancelled (\(reason))")
    }

    private func skipPrewarm(reason: String) {
        stopPrewarmTimersAndMonitor()
        if reason == "disabled" {
            prewarmState = .disabled
        } else {
            prewarmState = .skipped(reason)
        }
        diagnostics.appendLog(script: "watch", level: "info", message: "prewarm skipped (\(reason))")
    }

    private func failPrewarm(reason: String) {
        guard prewarmState == .loading else { return }
        stopPrewarmTimersAndMonitor()
        watchDocumentReady = false
        watchSpaReady = false
        prewarmNavigation = nil
        targetNavigation = nil
        watchHardLoadPendingCommit = false
        watchFallbackNavigationPending = false
        if watchPresentation == .hidden, currentWatchVideoId == nil, let wv = watchWebView {
            wv.stopLoading()
            wv.removeFromSuperview()
            watchWebView = nil
        }
        prewarmState = .failed
        diagnostics.appendLog(script: "watch", level: "warn", message: "prewarm failed (\(reason))")
    }

    private func finishPrewarmReady(reason: String?, href: String?) {
        guard prewarmState == .loading else { return }
        let elapsed = Int(Date().timeIntervalSince(prewarmStartedAt ?? Date()) * 1000)
        prewarmState = .ready
        watchDocumentReady = true
        watchSpaReady = true
        prewarmViewConsumed = false
        stopPrewarmTimersAndMonitor()
        updatePageIdle()
        diagnostics.appendLog(script: "watch", level: "info", message: "prewarm ready in \(elapsed)ms")
        diagnostics.appendLog(script: "watch", level: "debug", message: "SPA ready (router \(reason ?? "-")) \(href ?? "-")")
    }

    private func stopPrewarmTimersAndMonitor() {
        prewarmDelayToken = nil
        prewarmTimeoutToken = nil
        stopPrewarmMonitor()
    }

    private func stopPrewarmMonitor() {
        prewarmMonitorID = nil
        prewarmPathMonitor?.pathUpdateHandler = nil
        prewarmPathMonitor?.cancel()
        prewarmPathMonitor = nil
    }

    // MARK: Watch navigation coordinator (retained document + reveal gate)

    private func cancelPendingWatch() {
        pendingWatch = nil
    }

    private func showWatchCover(title: String?, thumbnailURL: URL?) {
        if watchCover == nil { watchCover = WatchLoadingCoverView(frame: rootView.bounds) }
        guard let cover = watchCover else { return }
        cover.configure(title: title, thumbnailURL: thumbnailURL)
        cover.beginLoading()
        cover.alpha = 1
        cover.isHidden = false
        cover.frame = rootView.bounds
        if cover.superview !== rootView { rootView.addSubview(cover) }
        rootView.bringSubviewToFront(cover)
        updateTopStrip()
    }

    private func hideWatchCover(animated: Bool, completion: (() -> Void)? = nil) {
        guard let cover = watchCover else { completion?(); return }
        cover.endLoading()
        guard cover.superview != nil else { completion?(); return }
        guard animated else {
            cover.removeFromSuperview()
            updateTopStrip()
            completion?()
            return
        }
        UIView.animate(withDuration: 0.18, delay: 0, options: [.curveEaseOut, .allowUserInteraction], animations: {
            cover.alpha = 0
        }, completion: { _ in
            // A new open may have re-shown the same cover while this fade was in flight.
            if cover.alpha == 0 {
                cover.removeFromSuperview()
                self.updateTopStrip()
                completion?()
            }
        })
    }

    private func beginWatchRequest(wv: WKWebView,
                                   videoId: String,
                                   url: URL,
                                   title: String?,
                                   thumbnailURL: URL?,
                                   resetMiniplayer: Bool,
                                   covered: Bool,
                                   keepsCard: Bool,
                                   muted: Bool,
                                   source: String) {
        cancelPendingWatch()
        watchRequestSerial += 1
        let token = "w\(watchRequestSerial)"
        let request = PendingWatchRequest(token: token, videoId: videoId, url: url, source: source,
                                          covered: covered, keepsCard: keepsCard)
        request.muted = muted
        pendingWatch = request
        if covered {
            showWatchCover(title: title, thumbnailURL: thumbnailURL)
        } else {
            hideWatchCover(animated: false)
        }
        scheduleWatchRevealCheck(token: token, after: 6.0, force: true)

        if watchDocumentReady, watchSpaReady, wv.url != nil {
            diagnostics.appendLog(script: "watch", level: "debug", message: "route via retained watch page (\(source))")
            request.attached = true
            // Reset the card and navigate in one evaluation to avoid racing its observers.
            let js = "(function(){try{var m=window.__onlyuMini;" +
                "if(\(resetMiniplayer ? "true" : "false") || (\(keepsCard ? "false" : "true") && m && m.isActive && m.isActive())){" +
                "if(!m || !m.exit || !m.exit({silent:true,action:'navigate'}))return false;}" +
                "return !!(window.__onlyuWatch && window.__onlyuWatch.navigate(\(Self.jsString(videoId)), \(Self.jsString(token)), \(!covered && !muted)))}catch(e){return false}})()"
            wv.evaluateJavaScript(js) { [weak self] result, error in
                Task { @MainActor [weak self] in
                    guard let self, self.pendingWatch === request else { return }
                    if error != nil || (result as? Bool) != true {
                        self.diagnostics.appendLog(script: "watch", level: "warn", message: "SPA navigation unavailable; loading document")
                        self.hardLoadWatch(request, wv: wv)
                    }
                }
            }
        } else {
            hardLoadWatch(request, wv: wv)
        }
    }

    private func hardLoadWatch(_ request: PendingWatchRequest, wv: WKWebView) {
        guard pendingWatch === request else { return }
        request.hardLoaded = true
        request.attached = false
        watchDocumentReady = false
        watchSpaReady = false
        watchHardLoadPendingCommit = true
        watchFallbackNavigationPending = false
        diagnostics.appendLog(script: "watch", level: "debug", message: "document load \(request.videoId)")
        targetNavigation = wv.load(URLRequest(url: request.url))
    }

    /// The new document is ready; arm the token on the route it already loaded so autoplay and
    /// readiness stages flow back without issuing another navigation.
    private func attachPendingWatch(_ request: PendingWatchRequest) {
        guard pendingWatch === request, let wv = watchWebView else { return }
        request.attached = true
        let js = "(function(){try{return !!(window.__onlyuWatch && window.__onlyuWatch.attach(\(Self.jsString(request.videoId)), \(Self.jsString(request.token)), \(!request.covered && !request.muted)))}catch(e){return false}})()"
        wv.evaluateJavaScript(js) { [weak self] result, error in
            Task { @MainActor [weak self] in
                guard let self, self.pendingWatch === request else { return }
                if error != nil || (result as? Bool) != true {
                    self.diagnostics.appendLog(script: "watch", level: "warn", message: "watch lifecycle unavailable after document load; revealing on cap")
                }
            }
        }
    }

    private func scheduleWatchRevealCheck(token: String, after delay: TimeInterval, force: Bool = false) {
        let attempt = pendingWatch?.loadAttempt
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self, let request = self.pendingWatch, request.token == token,
                  request.loadAttempt == attempt, !request.didReveal else { return }
            self.maybeRevealWatch(force: force)
        }
    }

    /// Reveal policy: the primary watch UI and playback should appear together. Once UI is
    /// ready we give the first frame up to 0.8 s; if the player is still buffering after that,
    /// reveal anyway so YouTube's own spinner is visible. A hard 6 s cap (scheduled by the
    /// caller) and a `failed` stage force the reveal so errors/timeouts never trap the cover.
    /// While the native player loads this video the cover stays, even at the cap: native has its
    /// own limit (14 s), and calls back when it starts or fails.
    private func maybeRevealWatch(force: Bool) {
        guard let request = pendingWatch, !request.didReveal else { return }
        let now = Date()
        if request.covered, nativePlayer.isStarting(request.videoId) {
            if force { request.capReached = true }
            return
        }
        let force = force || request.capReached
        if !force {
            guard let uiAt = request.uiAt else { return }
            let videoReady = request.playingAt != nil || request.frameAt != nil
            if !videoReady, now.timeIntervalSince(uiAt) < 0.8 { return }
        }
        request.didReveal = true
        pendingWatch = nil

        let total = Int(now.timeIntervalSince(request.startedAt) * 1000)
        func offset(_ date: Date?) -> String {
            guard let date else { return "-" }
            return "\(Int(date.timeIntervalSince(request.startedAt) * 1000))"
        }
        let summary = "ready \(request.videoId) in \(total)ms (\(request.source); route=\(offset(request.routeAt)) ui=\(offset(request.uiAt)) video=\(offset(request.playingAt)) frame=\(offset(request.frameAt)))\(force ? " [cap]" : "")"
        diagnostics.appendLog(script: "watch", level: "info", message: summary)
        if request.keepsCard, request.hardLoaded || request.lostCard { restoreMiniplayerCard(token: request.token) }
        if nativePlayer.holdsPage(request.videoId) { nativePlayer.holdPage() }
        // Off screen the fade's completion is unreliable, and the audio would stay gated.
        hideWatchCover(animated: UIApplication.shared.applicationState == .active) { [weak self] in
            guard let self, self.pendingWatch == nil,
                  self.watchPresentation != .hidden,
                  request.token == "w\(self.watchRequestSerial)",
                  let wv = self.watchWebView else { return }
            let js = "(function(){try{return !!(window.__onlyuAudioGate && window.__onlyuAudioGate.release(\(Self.jsString(request.token)), \(Self.jsString(request.videoId))))}catch(e){return false}})()"
            wv.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    /// A freshly loaded document isn't in card mode, and refuses to enter it until its player
    /// has started.
    private func restoreMiniplayerCard(token: String, attemptsLeft: Int = 10) {
        guard attemptsLeft > 0, watchPresentation == .miniplayer,
              token == "w\(watchRequestSerial)", let wv = watchWebView else { return }
        let js = "(function(){try{var m=window.__onlyuMini;return !!(m&&(m.isActive()||m.enter().ok))}catch(e){return false}})()"
        wv.evaluateJavaScript(js) { [weak self] result, _ in
            guard (result as? Bool) != true else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                self?.restoreMiniplayerCard(token: token, attemptsLeft: attemptsLeft - 1)
            }
        }
    }

    private func handleWatchStage(token: String, videoId: String?, stage: String) {
        guard let request = pendingWatch, request.token == token else { return }
        // Until the retry commits, stages still come from the document being replaced.
        if request.bootRetried, watchHardLoadPendingCommit { return }
        let now = Date()
        switch stage {
        case "boot-stalled":
            retryStalledLoad(request)
        case "route":
            if request.routeAt == nil { request.routeAt = now }
        case "ui":
            if request.uiAt == nil {
                request.uiAt = now
                scheduleWatchRevealCheck(token: token, after: 0.8)
                maybeRevealWatch(force: false)
            }
        case "playing":
            if request.playingAt == nil {
                request.playingAt = now
                maybeRevealWatch(force: false)
            }
        case "frame":
            if request.frameAt == nil {
                request.frameAt = now
                if request.playingAt == nil { request.playingAt = now }
                maybeRevealWatch(force: false)
            }
        case "fallback-hard":
            // The page-level router fallback is hard-navigating to the requested URL. The new
            // document will report watchShell; attach the token there before revealing it.
            request.hardLoaded = true
            request.attached = false
            watchDocumentReady = false
            watchSpaReady = false
            watchHardLoadPendingCommit = true
            watchFallbackNavigationPending = true
            targetNavigation = nil
        case "failed":
            diagnostics.appendLog(script: "watch", level: "warn", message: "readiness probe ended early for \(videoId ?? request.videoId); revealing")
            maybeRevealWatch(force: true)
        default:
            break
        }
    }

    /// The player started but the rest of YouTube's page did not: load the same URL once more
    /// behind the cover. An uncovered queue advance is left alone, since a reload could cut
    /// background audio. If the retry stalls too, the cap reveals the page.
    private func retryStalledLoad(_ request: PendingWatchRequest) {
        guard request.covered, request.hardLoaded, !request.bootRetried, let wv = watchWebView else { return }
        request.bootRetried = true
        request.loadAttempt += 1
        request.routeAt = nil
        request.uiAt = nil
        request.playingAt = nil
        request.frameAt = nil
        diagnostics.appendLog(script: "watch", level: "warn", message: "page boot stalled; reloading \(request.videoId)")
        hardLoadWatch(request, wv: wv)
        scheduleWatchRevealCheck(token: request.token, after: 6.0, force: true)
    }

    private func handleWatchShell(state: String, reason: String?, href: String?) {
        switch state {
        case "ready":
            // The 900 ms settle fallback is enough for a directly loaded watch document, but
            // the prewarmed home shell requires the stronger router-ready signal below.
            if prewarmState == .loading { return }
            applyWatchShellReady(reason: reason, href: href)
        case "router":
            if prewarmState == .loading, pendingWatch == nil {
                finishPrewarmReady(reason: reason, href: href)
                return
            }
            if let request = pendingWatch, request.hardLoaded, !request.attached {
                // Direct hard-loads may use the router signal early as well; the target-id
                // check on the shell href rejects any stale cancelled-prewarm message.
                let shellVideoId = href.flatMap { URL(string: $0) }.flatMap { Self.videoId(from: $0) }
                guard shellVideoId == request.videoId else {
                    diagnostics.appendLog(script: "watch", level: "debug", message: "ignored stale shell router \(href ?? "-") while waiting for \(request.videoId)")
                    return
                }
                applyWatchShellReady(reason: "router \(reason ?? "-")", href: href)
            } else if prewarmState == .ready || prewarmState == .loading {
                // Already handled by finishPrewarmReady/ready settle; nothing more to do.
            }
        default:
            return
        }
    }

    private func applyWatchShellReady(reason: String?, href: String?) {
        if let request = pendingWatch, request.hardLoaded, !request.attached {
            // A hard-loaded request is attached only to the document already sitting at its
            // target video. This rejects any late shell message from the document being replaced.
            let shellVideoId = href.flatMap { URL(string: $0) }.flatMap { Self.videoId(from: $0) }
            guard shellVideoId == request.videoId else {
                diagnostics.appendLog(script: "watch", level: "debug", message: "ignored stale shell \(href ?? "-") while waiting for \(request.videoId)")
                return
            }
        }
        watchDocumentReady = true
        watchSpaReady = true
        diagnostics.appendLog(script: "watch", level: "debug", message: "SPA ready (\(reason ?? "-")) \(href ?? "-")")
        if let request = pendingWatch, !request.attached {
            attachPendingWatch(request)
        } else if pendingWatch == nil, watchPresentation != .hidden, let href {
            openAudioGateForRevealedDocument(href: href)
        }
    }

    /// A document that finishes loading after the cover was already removed (6 s cap, or a page
    /// that reloaded itself) has no pending request to open its audio gate, and would stay
    /// silent. It is what the user is looking at, so open the gate for the video it shows.
    private func openAudioGateForRevealedDocument(href: String) {
        guard let wv = watchWebView,
              let videoId = URL(string: href).flatMap({ Self.videoId(from: $0) }) else { return }
        let js = "(function(){try{return !!(window.__onlyuAudioGate && window.__onlyuAudioGate.release('', \(Self.jsString(videoId))))}catch(e){return false}})()"
        wv.evaluateJavaScript(js, completionHandler: nil)
        diagnostics.appendLog(script: "watch", level: "debug", message: "audio gate opened for already revealed document \(videoId)")
    }

    private static let stopBrowsePlaybackJS = """
    (function(){
      try {
        var videos = [];
        var roots = [document];
        var shadowRoots = 0;
        var seen = 0;
        while (roots.length && seen < 6000) {
          var root = roots.shift();
          var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (var i = 0; i < all.length && seen < 6000; i++) {
            seen++;
            var el = all[i];
            if (el.tagName === 'VIDEO') { videos.push(el); }
            if (el.shadowRoot) { shadowRoots++; roots.push(el.shadowRoot); }
          }
        }
        var previews = document.querySelectorAll(
          'ytm-video-preview, ytd-video-preview, ytm-shorts-player, #shorts-player, ' +
          '#video-preview-container, #video-preview-portal'
        );
        var playingBefore = 0;
        for (var b = 0; b < videos.length; b++) {
          try { if (!videos[b].paused && !videos[b].ended) { playingBefore++; } } catch (e) {}
        }
        for (var p = 0; p < previews.length; p++) {
          try { if (typeof previews[p].pause === 'function') { previews[p].pause(); } } catch (e) {}
          try { if (typeof previews[p].stop === 'function') { previews[p].stop(); } } catch (e) {}
        }
        for (var k = 0; k < videos.length; k++) {
          try {
            videos[k].pause();
            videos[k].muted = true;
          } catch (e) {}
        }
        // Release the preview media (src/blob/MSE) so the browse WebContent process does not
        // keep holding a media/audio session while the watch WebView goes audible.
        for (var r = 0; r < videos.length; r++) {
          try {
            var sources = videos[r].querySelectorAll ? videos[r].querySelectorAll('source') : [];
            for (var s = 0; s < sources.length; s++) { sources[s].remove(); }
            videos[r].removeAttribute('src');
            if (typeof videos[r].load === 'function') { videos[r].load(); }
          } catch (e) {}
        }
        var main = document.querySelector('#movie_player');
        try { if (main && typeof main.pauseVideo === 'function') { main.pauseVideo(); } } catch (e) {}
        var playingAfter = 0;
        var detail = [];
        for (var m = 0; m < videos.length; m++) {
          try {
            if (!videos[m].paused && !videos[m].ended) { playingAfter++; }
            if (m < 4) {
              detail.push((videos[m].paused ? 'p' : 'P') + (videos[m].ended ? 'e' : '-') +
                ':' + Math.round(Number(videos[m].currentTime) || 0) +
                ':src=' + (videos[m].hasAttribute('src') ? '1' : '0') +
                ':cs=' + String(videos[m].currentSrc || '').slice(-16) +
                ':rs=' + String(videos[m].readyState));
            }
          } catch (e) {}
        }
        return 'videos=' + videos.length + ' playingBefore=' + playingBefore +
          ' playingAfter=' + playingAfter + ' previews=' + previews.length +
          ' shadowRoots=' + shadowRoots + ' main=' + (main ? 1 : 0) +
          ' [' + detail.join(' | ') + ']';
      } catch (e) { return 'error ' + e; }
    })()
    """

    /// Runs `stopBrowsePlaybackJS` in the browse web view and logs what it found/stopped.
    private func stopBrowsePlayback(reason: String, delay: Double = 0) {
        Task { [weak self] in
            if delay > 0 {
                try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            }
            guard let self else { return }
            do {
                let result = try await self.webView.evaluateJavaScript(Self.stopBrowsePlaybackJS)
                let summary = String(describing: result ?? "-")
                self.diagnostics.appendLog(
                    script: "watch",
                    level: "debug",
                    message: "preview stop (\(reason)): \(String(summary.prefix(360)))"
                )
            } catch {
                self.diagnostics.appendLog(
                    script: "watch",
                    level: "warn",
                    message: "preview stop (\(reason)) failed: \(error.localizedDescription)"
                )
            }
        }
    }

    private func presentWatchFullscreen(animated: Bool) {
        guard let wv = watchWebView else { return }
        watchPresentation = .fullscreen
        rootView.bringSubviewToFront(wv)
        if let cover = watchCover, cover.superview != nil {
            cover.frame = rootView.bounds
            rootView.bringSubviewToFront(cover)
        }
        let apply = {
            wv.frame = self.rootView.bounds
            wv.layer.cornerRadius = 0
        }
        if animated {
            UIView.animate(withDuration: 0.24, delay: 0, options: [.curveEaseInOut, .allowUserInteraction], animations: apply)
        } else {
            apply()
        }
    }

    /// Rounded 16:9 card corners matching the YouTube app miniplayer.
    static let miniplayerCornerRadius: CGFloat = 18

    /// Room for YouTube's header above a card in a top corner.
    private static let miniplayerHeaderClearance: CGFloat = 48

    /// Frame of the miniplayer card in root-view coordinates, in the chosen corner: just above
    /// the native tab bar (the root view itself already sits above the bar) or below the header.
    func miniplayerCardFrame() -> CGRect {
        let bounds = rootView.bounds
        let insets = rootView.safeAreaInsets
        let landscape = bounds.width > bounds.height
        let width = landscape ? min(bounds.width * 0.34, 280) : min(bounds.width * 0.58, 300)
        let height = width * 9 / 16
        let left = max(12, insets.left)
        let right = max(12, insets.right)
        let top = 12 + max(0, insets.top) + Self.miniplayerHeaderClearance
        let bottom = 12 + max(0, insets.bottom)
        let isLeft = miniplayerCorner == .topLeft || miniplayerCorner == .bottomLeft
        let isTop = miniplayerCorner == .topLeft || miniplayerCorner == .topRight
        return CGRect(x: isLeft ? left : bounds.width - right - width,
                      y: isTop ? top : bounds.height - bottom - height,
                      width: width, height: height)
    }

    /// Miniplayer activated (chevron in the watch web view): shrink the watch web view to the
    /// card frame over the untouched browse web view. No navigation → playback is untouched.
    func collapseWatchToMiniplayer() {
        guard let wv = watchWebView, watchPresentation != .miniplayer else { return }
        watchPresentation = .miniplayer
        rootView.bringSubviewToFront(wv)
        // Still loading, it lands on the card once it's ready.
        nativePlayer.setCard(true)
        let target = miniplayerCardFrame()
        UIView.animate(
            withDuration: 0.24,
            delay: 0,
            options: [.curveEaseInOut, .allowUserInteraction],
            animations: {
                wv.frame = target
                wv.layer.cornerRadius = Self.miniplayerCornerRadius
            }
        )
        diagnostics.appendLog(script: "watch", level: "info", message: "miniplayer card frame \(Int(target.width))x\(Int(target.height))")
    }

    /// Tapping the card: grow the same watch web view (still on its watch page) back to full screen.
    func expandWatch(source: String = "native") {
        guard let wv = watchWebView, watchPresentation != .fullscreen else { return }
        watchPresentation = .fullscreen
        rootView.bringSubviewToFront(wv)
        nativePlayer.setCard(false)
        // Ensure the page leaves card mode if native initiated the expand.
        wv.evaluateJavaScript("(function(){try{if(window.__onlyuMini&&window.__onlyuMini.exit)window.__onlyuMini.exit({focus:true,action:'expand'});}catch(e){}})()", completionHandler: nil)
        UIView.animate(
            withDuration: 0.24,
            delay: 0,
            options: [.curveEaseInOut, .allowUserInteraction],
            animations: {
                wv.frame = self.rootView.bounds
                wv.layer.cornerRadius = 0
            }
        )
        diagnostics.appendLog(script: "watch", level: "info", message: "expanded watch view (\(source))")
    }

    // MARK: Native bottom tab bar

    /// Half a second apart, counted once the video is no longer loading.
    private static let cardAttempts = 10

    static let validTabs: Set<String> = ["home", "shorts", "subscriptions", "you"]

    /// Switches destination from the native bottom bar (or the watch view's home logo).
    /// While a video is full-screen, first shrink it into the miniplayer card so playback
    /// continues, then switch the untouched browse view to the chosen tab.
    func selectTab(_ rawTab: String) {
        var tab = rawTab.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if tab == "subs" { tab = "subscriptions" }
        guard Self.validTabs.contains(tab) else { return }
        diagnostics.appendLog(script: "tabs", level: "info", message: "select \(tab)")
        cardRequestSerial += 1
        if watchWebView != nil, watchPresentation == .fullscreen {
            if nativePlayer.isActive {
                collapseWatchToMiniplayer()
            } else {
                shrinkWatch(for: tab, serial: cardRequestSerial, attemptsLeft: Self.cardAttempts)
            }
        }
        selectBrowseTab(tab)
    }

    /// Asks the watch page for the miniplayer card until it confirms. A loading video is
    /// waited for; one that can't become a card (ended, or still not playable) is closed so it
    /// doesn't cover the selected tab.
    private func shrinkWatch(for tab: String, serial: Int, attemptsLeft: Int) {
        guard serial == cardRequestSerial, watchPresentation == .fullscreen, let wv = watchWebView else { return }
        let retry = { [weak self] (left: Int) in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                self?.shrinkWatch(for: tab, serial: serial, attemptsLeft: left)
            }
        }
        // Until the new video shows, the page can only make a card of the previous one.
        // The reveal cap ends this wait.
        if pendingWatch != nil {
            retry(attemptsLeft)
            return
        }
        let js = "(function(){try{var v=document.querySelector('video');if(v&&v.ended)return 'ended';" +
            "var r=window.__onlyuMini.enter();return r.ok?'ok':r.reason}catch(e){return 'unavailable'}})()"
        wv.evaluateJavaScript(js) { [weak self] result, _ in
            Task { @MainActor [weak self] in
                guard let self, serial == self.cardRequestSerial, self.watchPresentation == .fullscreen else { return }
                let answer = result as? String ?? "unavailable"
                switch answer {
                case "ok":
                    // The page's `miniplayer active` message shrinks the view.
                    break
                case "already-active":
                    self.collapseWatchToMiniplayer()
                case "ended":
                    self.dismissWatch(source: "tab-\(tab)")
                default:
                    if attemptsLeft > 1 {
                        retry(attemptsLeft - 1)
                    } else {
                        self.diagnostics.appendLog(script: "tabs", level: "info", message: "no miniplayer (\(answer)); closing video")
                        self.dismissWatch(source: "tab-\(tab)")
                    }
                }
            }
        }
    }

    private func selectBrowseTab(_ tab: String) {
        let js = "(function(){try{return !!(window.__onlyuTabs && window.__onlyuTabs.select(\(Self.jsString(tab))))}catch(e){return false}})()"
        webView.evaluateJavaScript(js) { [weak self] result, error in
            guard let self else { return }
            if let error {
                self.diagnostics.appendLog(script: "tabs", level: "warn", message: "select \(tab) failed: \(error.localizedDescription)")
            } else if (result as? Bool) != true {
                self.diagnostics.appendLog(script: "tabs", level: "warn", message: "select \(tab): tab-bar.js unavailable or pivot item missing")
            }
        }
    }

    /// Dismisses the watch presentation and reveals the untouched browse web view underneath.
    /// The watch web view and its document are kept in the hierarchy behind browse so the next
    /// open can SPA-navigate instead of cold-loading YouTube again. The page is suspended and
    /// hidden to keep it silent while retained.
    func dismissWatch(source: String) {
        guard let wv = watchWebView else { return }
        nativeVideoSpike?.stop(restoreWeb: false, log: "watch-closed")
        nativePlayer.clearFailure()
        nativePlayer.exit(reason: "watch-closed", resume: .none)
        cancelPendingWatch()
        hideWatchCover(animated: false)
        // Before `.hidden`, so the page is told while it is still the playback owner.
        nativeAudioHandoff?.stop()
        watchPresentation = .hidden
        wv.evaluateJavaScript("(function(){try{if(window.__onlyuWatch&&window.__onlyuWatch.suspend){window.__onlyuWatch.suspend();}else{var p=document.getElementById('movie_player');if(p&&p.pauseVideo)p.pauseVideo();var v=document.querySelector('video');if(v)v.pause();}}catch(e){}})()", completionHandler: nil)
        rootView.bringSubviewToFront(webView)
        currentWatchVideoId = nil
        onWatchClosed?()
        diagnostics.appendLog(script: "watch", level: "info", message: "dismissed (\(source); retained)")
    }

    /// Lets the browse page scroll up behind the status bar while its header stays below it
    /// (docs/ARCHITECTURE.md §3). Only the browse web view leaves `rootView`'s bounds, so
    /// videos, the miniplayer and their covers keep their coordinates.
    private func layoutBrowseWebView() {
        var inset: CGFloat = 0
        if #available(iOS 26.0, *) {
            // Google's sign-in pages stay below the status bar. There is no URL yet at launch.
            let host = webView.url?.host ?? "youtube.com"
            if host == "youtube.com" || host.hasSuffix(".youtube.com") {
                inset = rootView.window?.safeAreaInsets.top ?? 0
            }
        }
        let bounds = rootView.bounds
        let frame = CGRect(x: 0, y: -inset, width: bounds.width, height: bounds.height + inset)
        if webView.frame != frame { webView.frame = frame }
        browseTopView.frame = CGRect(x: 0, y: 0, width: bounds.width, height: inset + BrowseTopView.fade)
        browseTopView.isHidden = inset == 0
        topStrip.frame = CGRect(x: 0, y: -inset, width: bounds.width, height: inset)
        guard inset != browseTopInset else { return }
        let scrollView = webView.scrollView
        // The same content stays in place on screen.
        let offsetY = scrollView.contentOffset.y - (inset - browseTopInset)
        browseTopInset = inset
        scrollView.contentInset.top = inset
        scrollView.verticalScrollIndicatorInsets.top = inset
        if #available(iOS 26.0, *) {
            webView.obscuredContentInsets = UIEdgeInsets(top: inset, left: 0, bottom: 0, right: 0)
            // iOS and WebKit each cover this area with a solid band; `browseTopView` draws the blur.
            scrollView.topEdgeEffect.isHidden = true
            // Private, so checked first; without it the band stays. KVC finds the underscored
            // setter from the plain key.
            if webView.responds(to: NSSelectorFromString("_setShouldSuppressTopColorExtensionView:")) {
                webView.setValue(true, forKey: "shouldSuppressTopColorExtensionView")
            }
        }
        scrollView.contentOffset.y = offsetY
        homeCover.topInset = inset
    }

    private func updateTopStrip(duration: TimeInterval = 0) {
        let covered = watchPresentation == .fullscreen || watchCover?.superview != nil
        rootView.bringSubviewToFront(topStrip)
        UIView.animate(withDuration: duration, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
            self.topStrip.alpha = covered ? 1 : 0
        }
    }

    private func layoutWebViews() {
        layoutBrowseWebView()
        guard let wv = watchWebView else { return }
        switch watchPresentation {
        case .fullscreen:
            wv.frame = rootView.bounds
            wv.layer.cornerRadius = 0
        case .miniplayer:
            // A drag owns the frame, unless the root size changed (rotation).
            if isDraggingCard {
                guard cardDragRootSize != rootView.bounds.size else { break }
                endCardDrag()
                cardPan?.isEnabled = false
                cardPan?.isEnabled = true
            }
            wv.frame = miniplayerCardFrame()
            wv.layer.cornerRadius = Self.miniplayerCornerRadius
        case .hidden:
            // Keep the retained document at its last full-screen size behind browse.
            wv.frame = rootView.bounds
        }
        if let cover = watchCover, cover.superview === rootView {
            cover.frame = rootView.bounds
            if watchPresentation != .hidden { rootView.bringSubviewToFront(cover) }
        }
        nativeVideoSpike?.refreshOverlayRect()
    }

    // MARK: Phase 0 native AVPlayer video spike (hybrid overlay)

    /// Makes the watch web view transparent over the native player surface while the spike
    /// runs, and restores the opaque black watch view on stop/fallback.
    private func nativeVideoOverlayChanged(_ active: Bool) {
        guard let wv = watchWebView else { return }
        let surface = nativeVideoSpike.surfaceView
        if active {
            if surface.superview !== rootView {
                rootView.insertSubview(surface, belowSubview: wv)
            }
            surface.isHidden = false
            wv.isOpaque = false
            wv.backgroundColor = .clear
            wv.scrollView.isOpaque = false
            wv.scrollView.backgroundColor = .clear
            wv.layer.backgroundColor = UIColor.clear.cgColor
            diagnostics.appendLog(script: "native-video", level: "info", message: "overlay mount: watch view transparent, surface below watch view")
        } else {
            surface.isHidden = true
            surface.removeFromSuperview()
            wv.isOpaque = true
            wv.backgroundColor = .black
            wv.scrollView.isOpaque = true
            wv.scrollView.backgroundColor = .black
            wv.layer.backgroundColor = UIColor.black.cgColor
            diagnostics.appendLog(script: "native-video", level: "info", message: "overlay unmount: watch view restored opaque")
        }
    }

    private func handleNativeVideoMessage(_ message: NativeVideoMessage) {
        if message.action == "urlProbe" {
            let url = message.url.flatMap { URL(string: $0) }
            let keys = Self.queryKeys(url)
            let host = url?.host ?? "-"
            let http = message.http ?? 0
            let ok = message.ok == true
            diagnostics.appendLog(
                script: "native-video",
                level: ok ? "info" : "warn",
                message: "page fetch probe result id=\(message.probeId ?? "-") ok=\(ok ? 1 : 0) http=\(http) " +
                    "status=\(message.statusText?.isEmpty == false ? message.statusText! : "-") " +
                    "host=\(host) keys=[\(keys)] bytes=\(message.bytes ?? 0) " +
                    "contentType=\(String((message.contentType ?? "-").prefix(36))) " +
                    "contentRange=\(String((message.contentRange ?? "-").prefix(36)))" +
                    ((message.error?.isEmpty == false) ? " error=\(message.error!)" : "")
            )
            return
        }
        guard message.action == "rect" else { return }
        guard let wv = watchWebView else { return }
        let viewportW = message.viewportWidth ?? Double(wv.bounds.width)
        let viewportH = message.viewportHeight ?? Double(wv.bounds.height)
        let scaleX = viewportW > 1 ? wv.bounds.width / CGFloat(viewportW) : 1
        let scaleY = viewportH > 1 ? wv.bounds.height / CGFloat(viewportH) : 1
        let x = wv.frame.minX + CGFloat(message.x ?? 0) * scaleX
        let y = wv.frame.minY + CGFloat(message.y ?? 0) * scaleY
        let width = CGFloat(message.width ?? 0) * scaleX
        let height = CGFloat(message.height ?? 0) * scaleY
        guard message.found == true, width > 1, height > 1 else {
            diagnostics.appendLog(script: "native-video", level: "warn",
                                  message: "rect not found video=\(message.videoId ?? "-") viewport=\(Int(viewportW))x\(Int(viewportH))")
            return
        }
        let frame = CGRect(x: x, y: y, width: width, height: height)
        nativeVideoSpike.surfaceView.frame = frame
        nativeVideoSpike.surfaceView.isHidden = false
        diagnostics.appendLog(script: "native-video", level: "info",
                              message: "rect video=\(message.videoId ?? "-") css=\(Int(message.width ?? 0))x\(Int(message.height ?? 0)) " +
                                  "at(\(Int(message.x ?? 0)),\(Int(message.y ?? 0))) -> root=\(Int(x)),\(Int(y)),\(Int(width)),\(Int(height)) " +
                                  "viewport=\(Int(viewportW))x\(Int(viewportH)) dpr=\(String(format: "%.1f", message.dpr ?? 1))")
    }

    func nativeVideoSpikeVideoId() -> String {
        currentWatchVideoId ?? ""
    }

    func runNativeVideoSpike(mode: String, videoId: String) {
        guard NativeVideoSpikeFeature.isEnabled else {
            diagnostics.setNativeVideoStatus("dormant (Phase 0 no-go; launch with ONLYU_NATIVE_VIDEO_SPIKE=1)")
            diagnostics.appendLog(script: "native-video", level: "warn",
                                  message: "spike is dormant after Phase 0 no-go (ONLYU_NATIVE_VIDEO_SPIKE=1 enables it)")
            return
        }
        #if ONLYU_NATIVE_VIDEO_SPIKE
        if runHighResTest(mode: mode) { return }
        #endif
        let trim = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let testMode = NativeVideoSpike.TestMode(rawValue: mode) else {
            diagnostics.setNativeVideoStatus("error: unknown mode \(mode)")
            return
        }
        guard let wv = watchWebView else {
            diagnostics.setNativeVideoStatus("error: open a video first")
            diagnostics.appendLog(script: "native-video", level: "warn",
                                  message: "spike refused: no watch page — open a video before running")
            return
        }
        // Local synthetic clip tests do not resolve YouTube streams, so they only need the
        // watch page as an overlay host (no valid video id required).
        if testMode == .localMuxed || testMode == .localComposition {
            let id = trim.isEmpty ? (currentWatchVideoId ?? "local") : trim
            let context = NativeVideoSpike.Context(
                videoId: id, apiKey: "", clientVersion: "", visitorData: "", hl: "", gl: "", userAgent: ""
            )
            nativeVideoSpike.start(mode: testMode, videoId: id, context: context)
            return
        }
        guard Self.isValidVideoId(trim) else {
            diagnostics.setNativeVideoStatus("error: invalid video id")
            diagnostics.appendLog(script: "native-video", level: "warn", message: "spike refused: invalid video id \"\(trim)\"")
            return
        }
        let script = "(function(){try{var n=window.__onlyuNativeVideo;if(!n||!n.context)return '';return JSON.stringify(n.context());}catch(e){return '';}})()"
        wv.evaluateJavaScript(script) { [weak self] result, error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let error {
                    self.diagnostics.setNativeVideoStatus("error: page context failed")
                    self.diagnostics.appendLog(script: "native-video", level: "warn",
                                               message: "spike context failed: \(error.localizedDescription)")
                    return
                }
                let jsonText = result as? String ?? ""
                guard let data = jsonText.data(using: .utf8),
                      let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                    self.diagnostics.setNativeVideoStatus("error: native-video.js not ready")
                    self.diagnostics.appendLog(script: "native-video", level: "warn",
                                               message: "spike refused: window.__onlyuNativeVideo.context() returned empty (page still loading?)")
                    return
                }
                let context = NativeVideoSpike.Context(
                    videoId: dict["videoId"] as? String ?? "",
                    apiKey: dict["apiKey"] as? String ?? "",
                    clientVersion: dict["clientVersion"] as? String ?? "",
                    visitorData: dict["visitorData"] as? String ?? "",
                    hl: dict["hl"] as? String ?? "",
                    gl: dict["gl"] as? String ?? "",
                    userAgent: dict["userAgent"] as? String ?? "",
                    loggedIn: Self.describeJSONScalar(dict["loggedIn"]),
                    sessionIndex: Self.describeJSONScalar(dict["sessionIndex"]),
                    pageContext: dict["pageContext"] as? [String: Any],
                    pageFormats: dict["pageFormats"] as? [String: Any]
                )
                if let pageId = dict["videoId"] as? String, !pageId.isEmpty,
                   !trim.isEmpty, pageId != trim {
                    self.diagnostics.appendLog(script: "native-video", level: "warn",
                                               message: "spike requested video=\(trim) but page video=\(pageId) (overlay will use page rect)")
                }
                self.nativeVideoSpike.start(mode: testMode, videoId: trim, context: context)
            }
        }
    }

    func stopNativeVideoSpike() {
        #if ONLYU_NATIVE_VIDEO_SPIKE
        highResPlayback.stop("stopped by hand")
        if highResTest.isRunning {
            highResTest.stop()
            return
        }
        #endif
        nativeVideoSpike?.stop(restoreWeb: true, log: "ui-stop")
    }

    #if ONLYU_NATIVE_VIDEO_SPIKE
    /// For the simulator, where Diagnostics can't be opened: `ONLYU_HIGHRES_TEST` is a mode below,
    /// or "copy:<video id>". `ONLYU_HIGHRES_SECONDS` shortens the run.
    private func runHighResTestAtLaunch() {
        guard let mode = ProcessInfo.processInfo.environment["ONLYU_HIGHRES_TEST"] else { return }
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            if mode.hasPrefix("play:") {
                self?.openWatch(videoId: String(mode.dropFirst("play:".count)), source: "highres-test")
                try? await Task.sleep(for: .seconds(12))
                _ = self?.runHighResTest(mode: "play")
            } else if mode.hasPrefix("copy:") {
                self?.openWatch(videoId: String(mode.dropFirst("copy:".count)), source: "highres-test")
                try? await Task.sleep(for: .seconds(15))
                _ = self?.runHighResTest(mode: "copy")
            } else {
                _ = self?.runHighResTest(mode: mode)
            }
        }
    }

    /// Tests V and C. False if `mode` is another test's.
    private func runHighResTest(mode: String) -> Bool {
        let seconds = ProcessInfo.processInfo.environment["ONLYU_HIGHRES_SECONDS"].flatMap(Int.init)
        if mode == "play" {
            highResPlayback.start()
            return true
        }
        if mode == "copy" {
            guard watchWebView != nil, watchPresentation != .hidden else {
                diagnostics.setNativeVideoStatus("Test C: open a 4K video first")
                return true
            }
            // It measures the web player, so that has to be the one playing.
            if nativePlayer.ownsPlayback { nativePlayer.useWebPlayer() }
            highResTest.startCopy(minutes: seconds.map { Double($0) / 60 } ?? 10)
            return true
        }
        guard mode.hasPrefix("clips:") else { return false }
        guard watchPresentation == .hidden else {
            diagnostics.setNativeVideoStatus("Test V: close the video first")
            return true
        }
        highResTest.startClips(mode.dropFirst("clips:".count).split(separator: ",").map(String.init),
                               seconds: seconds ?? 288)
        return true
    }
    #endif

    private static func queryKeys(_ url: URL?) -> String {
        guard let url,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems, !items.isEmpty else { return "-" }
        return items.map(\.name).sorted().joined(separator: ",")
    }

    private static func describeJSONScalar(_ value: Any?) -> String {
        guard let value else { return "-" }
        if let flag = value as? Bool { return flag ? "true" : "false" }
        if let number = value as? NSNumber { return number.stringValue }
        if let text = value as? String, !text.isEmpty { return text }
        return "-"
    }

    // MARK: Hidden diagnostics gesture (three-finger double tap)

    private func installHiddenDiagnosticsGesture() {
        let gesture = UITapGestureRecognizer(target: self, action: #selector(handleHiddenDiagnosticsGesture(_:)))
        gesture.numberOfTouchesRequired = 3
        gesture.numberOfTapsRequired = 2
        gesture.cancelsTouchesInView = false
        gesture.delaysTouchesBegan = false
        gesture.delaysTouchesEnded = false
        gesture.delegate = self
        rootView.addGestureRecognizer(gesture)
    }

    @objc private func handleHiddenDiagnosticsGesture(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended else { return }
        Log.diagnostics.info("hidden diagnostics gesture recognised")
        onHiddenDiagnosticsGesture?()
    }
}

// MARK: - WKNavigationDelegate

extension BrowserController: WKNavigationDelegate {
    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else {
            decisionHandler(.allow)
            return
        }
        guard Self.allowedSchemes.contains(scheme) else {
            // Never let the page hand off to the YouTube app, Safari, or the App Store.
            Log.web.info("cancelled navigation to scheme \(scheme, privacy: .public)")
            diagnostics.appendLog(script: "web", level: "info", message: "cancelled \(scheme) navigation")
            decisionHandler(.cancel)
            return
        }
        // Watch web view: a browser history back/forward that would leave the watch page
        // (direct-loaded /watch has no useful previous entry) dismisses to browse instead.
        if webView === watchWebView, navigationAction.navigationType == .backForward {
            if let url = navigationAction.request.url, url.path == "/watch" {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
                dismissWatch(source: "watch-history-back")
            }
            return
        }
        // Browse web view must stay on browse: a main-frame /watch navigation (missed tap
        // interception or hard link) is cancelled and routed to the watch web view instead.
        if webView === self.webView,
           navigationAction.targetFrame?.isMainFrame == true,
           url.host?.contains("youtube.com") == true,
           url.path == "/watch",
           let videoId = Self.videoId(from: url) {
            decisionHandler(.cancel)
            openWatch(videoId: videoId, href: "/watch?\(url.query ?? "v=\(videoId)")", source: "browse-navigation")
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if let load = homeLoad(for: navigation) { pollHomeFeed(load) }
        // A new document starts with its header showing.
        if webView === self.webView { browseTopView.setHeader(visible: true, mode: "") }
        if webView === watchWebView {
            // A prewarm navigation that commits after it was cancelled/superseded must never
            // clear the target's pending-commit guard or reset its request.
            if let prewarmNav = prewarmNavigation, navigation === prewarmNav {
                if prewarmState == .loading {
                    watchHardLoadPendingCommit = false
                } else {
                    diagnostics.appendLog(script: "watch", level: "debug", message: "ignored stale prewarm commit")
                }
                return
            }
            // Only the stored target navigation clears/resets the current target request.
            if let targetNav = targetNavigation, navigation === targetNav {
                watchHardLoadPendingCommit = false
                watchFallbackNavigationPending = false
                if let request = pendingWatch {
                    request.attached = false
                    request.hardLoaded = true
                    watchDocumentReady = false
                    watchSpaReady = false
                }
                return
            }
            // Page-level SPA fallback does `location.href = ...` itself; `handleWatchStage`
            // already marked the request hard-loaded, so this commit only lifts the guard.
            // The reveal cap may already have consumed the request; the guard must still lift or
            // the new document's shell message (which opens its audio gate) would be ignored.
            if watchFallbackNavigationPending {
                watchFallbackNavigationPending = false
                watchHardLoadPendingCommit = false
                return
            }
            diagnostics.appendLog(script: "watch", level: "debug", message: "ignored unexpected watch commit")
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        diagnostics.notePageFinished(url: webView.url?.absoluteString)
        if webView === self.webView {
            schedulePrewarmAttempt()
            if let load = homeLoad(for: navigation) {
                endHomeLoad(load, after: Self.homeFeedGrace, reason: "finished without videos")
            }
        }
        if webView === watchWebView, let url = webView.url,
           url.host?.contains("youtube.com") == true, url.path == "/watch",
           let videoId = Self.videoId(from: url) {
            currentWatchVideoId = videoId
        }
        // A new document always starts awake.
        updatePageIdle()
    }

    private func handleWatchNavigationFailure(navigation: WKNavigation?, error: Error) {
        if let prewarmNav = prewarmNavigation, navigation === prewarmNav {
            if prewarmState == .loading {
                diagnostics.appendLog(script: "watch", level: "warn", message: "prewarm navigation failed: \(error.localizedDescription)")
                failPrewarm(reason: "navigation-failed")
            } else {
                diagnostics.appendLog(script: "watch", level: "debug", message: "ignored stale prewarm navigation failure")
            }
            return
        }
        guard let request = pendingWatch else { return }
        // The boot retry cancels the load it replaces; that is not a failure.
        let nsError = error as NSError
        if request.bootRetried, nsError.domain == NSURLErrorDomain, nsError.code == NSURLErrorCancelled { return }
        watchHardLoadPendingCommit = false
        watchFallbackNavigationPending = false
        maybeRevealWatch(force: true)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        Log.web.error("navigation failed: \(error.localizedDescription, privacy: .public)")
        diagnostics.appendLog(script: "web", level: "error", message: "navigation failed: \(error.localizedDescription)")
        if homeLoad(for: navigation) != nil { endHomeLoad(reason: "failed") }
        if webView === watchWebView {
            handleWatchNavigationFailure(navigation: navigation, error: error)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // Before the early returns: a cancelled load must still remove the cover.
        if homeLoad(for: navigation) != nil { endHomeLoad(reason: "failed") }
        // Cancelled navigations (our own scheme cancellations) are not failures.
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 { return }
        Log.web.error("provisional navigation failed: \(error.localizedDescription, privacy: .public)")
        diagnostics.appendLog(script: "web", level: "error", message: "load failed: \(error.localizedDescription)")
        if webView === watchWebView {
            handleWatchNavigationFailure(navigation: navigation, error: error)
        }
    }

    /// iOS killed a page's process, which leaves a blank view until it is loaded again.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        let isWatch = webView === watchWebView
        diagnostics.appendLog(script: "web", level: "warn",
                              message: "\(isWatch ? "watch" : "browse") page process died; reloading")
        if isWatch {
            nativePlayer.pageLost(covered: pendingWatch?.covered == true)
            watchDocumentReady = false
            watchSpaReady = false
            // A video still opening is loaded again so its token gets attached to the new page.
            if let request = pendingWatch {
                hardLoadWatch(request, wv: webView)
                return
            }
        }
        webView.reload()
    }
}

// MARK: - WKUIDelegate

extension BrowserController: WKUIDelegate {
    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        // Only popups (`target="_blank"`, `window.open`) with no target frame reach this delegate.
        guard navigationAction.targetFrame == nil, let url = navigationAction.request.url else { return nil }
        let scheme = url.scheme?.lowercased() ?? ""
        guard Self.allowedSchemes.contains(scheme) else {
            Log.web.info("cancelled popup with scheme \(scheme, privacy: .public)")
            return nil
        }
        // Ignore the initial about:blank window some popups open before navigating: loading it in
        // the main web view would replace the current page with a blank one.
        if scheme == "about" { return nil }
        // A popup from browse to a video opens in the watch web view instead.
        if webView === self.webView, url.host?.contains("youtube.com") == true, url.path == "/watch",
           let videoId = Self.videoId(from: url) {
            openWatch(videoId: videoId, href: "/watch?\(url.query ?? "v=\(videoId)")", source: "browse-popup")
            return nil
        }
        Log.web.info("popup loaded in same web view: \(url.absoluteString, privacy: .public)")
        diagnostics.appendLog(script: "web", level: "info", message: "popup loaded in same web view")
        webView.load(URLRequest(url: url))
        return nil
    }
}

// MARK: - WKScriptMessageHandler

extension BrowserController: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.name == WebViewConfigurationBuilder.bridgeName else { return }
        let fromWatch = (message.webView === watchWebView)
        guard let bridgeMessage = BridgeMessage(body: message.body) else {
            Log.bridge.error("undecodable bridge payload: \(String(describing: message.body), privacy: .public)")
            return
        }
        diagnostics.record(bridgeMessage)

        switch bridgeMessage {
        case let .openWatch(videoId, href, title, thumbnailURL):
            openWatch(videoId: videoId, href: href, title: title, thumbnailURL: thumbnailURL, source: "browse-tap")
        case let .watchShell(state, reason, href):
            if fromWatch, !watchHardLoadPendingCommit {
                handleWatchShell(state: state, reason: reason, href: href)
            }
        case let .watchStage(token, videoId, stage, _):
            if fromWatch { handleWatchStage(token: token, videoId: videoId, stage: stage) }
        case let .watchRoute(videoId, _):
            if fromWatch, let videoId, Self.isValidVideoId(videoId) {
                currentWatchVideoId = videoId
                pageShows(videoId)
            }
        case .watchExit:
            dismissWatch(source: "watch-back")
        case let .topBar(visible, mode):
            if !fromWatch { browseTopView.setHeader(visible: visible, mode: mode) }
        case let .tabState(active, avatarURL):
            if !fromWatch { onTabState?(active, avatarURL) }
        case let .tabSelect(tab):
            selectTab(tab)
        case let .miniplayer(state, action):
            if state == "active" {
                collapseWatchToMiniplayer()
            } else if state == "closed" {
                if action == "expand" {
                    expandWatch(source: "miniplayer-expand")
                } else if action == "lost", let request = pendingWatch, request.keepsCard {
                    // YouTube rebuilt the player for the next video; the user didn't close it.
                    request.lostCard = true
                } else {
                    dismissWatch(source: "miniplayer-close")
                }
            }
        case let .queue(command):
            onQueueAdd?(command)
        case let .player(event):
            // A closed watch page can still report its last events.
            guard watchWebView == nil || (fromWatch && watchPresentation != .hidden) else { break }
            if fromWatch, event.event == "videoChanged" || event.event == "playing", let id = event.videoId {
                // A reloaded page has forgotten that it is held.
                if nativePlayer.holdsPage(id) { nativePlayer.holdPage() }
                pageShows(id)
            }
            if event.event == "ended" { backgroundKeeper?.holdForNextVideo() }
            if event.event == "playing" { backgroundKeeper?.nextVideoStarted() }
            onPlayerEvent?(event)
        case let .nativeAudio(message):
            if fromWatch, !nativePlayer.isActive { nativeAudioHandoff?.handle(message) }
        case let .nativeVideo(message):
            if fromWatch { handleNativeVideoMessage(message) }
        case let .nativePlayer(message):
            if fromWatch { handleNativePlayerMessage(message) }
        default:
            break
        }
    }
}

// MARK: - Queue commands (native → page)

extension BrowserController {
    static func isValidVideoId(_ id: String) -> Bool { id.isYouTubeVideoID }

    fileprivate static let queueSource = "queue"

    private static func jsString(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let array = String(data: data, encoding: .utf8) else { return "\"\"" }
        // JSONSerialization returns `["…"]`; strip the surrounding brackets.
        return String(array.dropFirst().dropLast())
    }
}

extension BrowserController: QueuePlaybackHost {
    /// Queue playback goes through the same watch coordinator as a browse tap: retained-page
    /// SPA navigation when available, hard load otherwise.
    func playQueueVideo(id: String, style: QueuePlayStyle) -> Bool {
        guard Self.isValidVideoId(id) else {
            Log.queue.error("refused to play invalid video id")
            return false
        }
        diagnostics.appendLog(script: "queue", level: "info", message: "play \(id)")
        openWatch(videoId: id, source: Self.queueSource, keepsView: style == .keepCurrentView)
        return true
    }

    func probeQueueVideo(id: String) async -> QueueProbe {
        if nativePlayer.videoId == id, nativePlayer.isStreaming { return .playing }
        guard let wv = watchWebView else { return .loading }
        let handingOver = nativePlayer.failure?.videoId == id
        let js = "(function(){try{if(navigator.onLine===false)return 'offline';return window.__onlyuQueue.probe(\(Self.jsString(id)));}catch(e){return 'loading'}})()"
        let value = try? await wv.evaluateJavaScript(js)
        let probe = (value as? String).flatMap(QueueProbe.init(rawValue:)) ?? .loading
        // A video YouTube doesn't have is skipped. Otherwise the queue waits for the web player,
        // which takes over once the app is in front.
        if handingOver { return probe == .failed ? .failed : .ready }
        return probe
    }
}

// MARK: - Optional native player

extension BrowserController {
    private func handleNativePlayerMessage(_ message: NativePlayerMessage) {
        switch message.action {
        case "request":
            guard watchPresentation == .fullscreen, pendingWatch == nil,
                  message.videoId == currentWatchVideoId else { return }
            nativePlayer.request(message)
        case "fullscreen":
            // The page asked for full screen (the pull-down on the title, TESTING.md §44).
            guard watchPresentation == .fullscreen, message.videoId == nativePlayer.videoId else { return }
            nativePlayer.setFullscreen(true)
        case "rect":
            if message.videoId == nativePlayer.videoId { nativePlayer.updateRect(message) }
        default:
            break
        }
    }

    /// The page reports a video. If it moved on by itself (a suggestion was tapped, or the web
    /// player autoplayed), the native player follows.
    private func pageShows(_ videoId: String) {
        // While our own navigation is under way the page still reports the previous video.
        guard pendingWatch == nil, watchPresentation != .hidden else { return }
        // A suggestion tapped in the page doesn't always report its route.
        if Self.isValidVideoId(videoId) { currentWatchVideoId = videoId }
        if let failed = nativePlayer.failure?.videoId {
            guard failed != videoId else { return }
            nativePlayer.clearFailure()
        }
        if let native = nativePlayer.videoId {
            guard native != videoId else { return }
            if nativePlayer.policy.swapsInPlace(nativeActive: nativePlayer.isActive, keepsView: true,
                                                enabled: NativePlayer.alwaysNative) {
                nativePlayer.switchTo(videoId: videoId)
                return
            }
            nativePlayer.exit(reason: "page-moved", resume: .none)
        }
        nativePlayer.autoStart(videoId: videoId, held: true)
    }

    /// The web player takes over this video, after native failed. The page may still be loading
    /// it, so this is tried for a while, and stays held until then.
    private func resumeWeb(videoId: String, time: Double?, rate: Float?, playing: Bool, attemptsLeft: Int = 30) {
        guard Self.isValidVideoId(videoId), currentWatchVideoId == videoId, watchPresentation != .hidden,
              !nativePlayer.ownsPlayback, let wv = watchWebView else { return }
        if attemptsLeft == 30 {
            diagnostics.appendLog(script: "watch", level: "info",
                                  message: "web player takes over \(videoId) playing=\(playing ? 1 : 0)")
            // The page should show, ready or not.
            maybeRevealWatch(force: true)
            if watchPresentation == .miniplayer { restoreMiniplayerCard(token: "w\(watchRequestSerial)") }
        }
        // A negative time or rate leaves the page's own.
        let js = "(function(){try{if(window.__onlyuAudioGate)window.__onlyuAudioGate.open();" +
            "var p=window.__onlyuNativePlayer;" +
            "return !!p.snapshot(\(Self.jsString(videoId)))&&" +
            "p.restore(\(Self.jsString(videoId)),\(time ?? -1),\(playing),\(rate ?? -1));}catch(e){return false}})()"
        wv.evaluateJavaScript(js) { [weak self] result, _ in
            guard (result as? Bool) != true else { return }
            guard attemptsLeft > 1 else {
                self?.diagnostics.appendLog(script: "watch", level: "warn", message: "web player didn't take \(videoId)")
                // Let the page's own controls work.
                wv.evaluateJavaScript("window.__onlyuNativePlayer&&window.__onlyuNativePlayer.setState('idle')",
                                      completionHandler: nil)
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                self?.resumeWeb(videoId: videoId, time: time, rate: rate, playing: playing,
                                attemptsLeft: attemptsLeft - 1)
            }
        }
    }

    /// The queue replaces the ended video in the same player. With the setting off it plays in
    /// the web player as before.
    private func nativeVideoEnded(_ event: PlayerEvent) {
        guard let videoId = event.videoId else { return }
        if onQueueWillAdvance?(videoId) == true,
           !nativePlayer.policy.swapsInPlace(nativeActive: true, keepsView: true, enabled: NativePlayer.alwaysNative) {
            backgroundKeeper.holdForNextVideo()
            nativePlayer.exit(reason: "ended-queue", resume: .none)
        }
        onPlayerEvent?(event)
    }
}

// MARK: - Lock screen next / previous

extension BrowserController {
    func remoteNext() {
        guard watchPresentation != .hidden, let wv = watchWebView else { return }
        diagnostics.appendLog(script: "queue", level: "info", message: "remote-control: next received")
        if onQueueNext?() == true { return }
        // The native player already knows the suggestion; the page may be asleep.
        if let id = nativePlayer.upNextId, Self.isValidVideoId(id) {
            openWatch(videoId: id, source: "remote-next", keepsView: true)
            return
        }
        let current = currentWatchVideoId
        let js = "(function(){try{return window.__onlyuQueue.upNext()}catch(e){return null}})()"
        wv.evaluateJavaScript(js) { [weak self] result, _ in
            Task { @MainActor [weak self] in
                guard let self, self.watchPresentation != .hidden, self.currentWatchVideoId == current else { return }
                guard let id = result as? String, Self.isValidVideoId(id), id != current else {
                    self.diagnostics.appendLog(script: "queue", level: "info", message: "next: no up-next video")
                    return
                }
                self.openWatch(videoId: id, source: "remote-next", keepsView: true)
            }
        }
    }

    func remotePrevious(position: Double) {
        guard watchPresentation != .hidden else { return }
        diagnostics.appendLog(script: "queue", level: "info",
                              message: "remote-control: previous received at \(Int(position))s")
        // Past the first seconds, "previous" restarts in place rather than through the web player.
        if nativePlayer.isActive, nativePlayer.currentPosition > 3 {
            nativePlayer.remoteRestart()
            return
        }
        if onQueuePrevious?(position) == true { return }
        if nativePlayer.isActive {
            nativePlayer.remoteRestart()
        } else if nativeAudioHandoff.ownsRemoteCommands {
            nativeAudioHandoff.remoteRestart()
        } else {
            backgroundKeeper.restartVideo()
        }
    }
}

// MARK: - Miniplayer (native → page)

extension BrowserController {
    /// Starts the miniplayer from native code (diagnostics, shortcuts, tests).
    /// The user-facing entry point is the chevron button inside the watch web view.
    func enterMiniplayer() {
        diagnostics.appendLog(script: "miniplayer", level: "info", message: "enter from native")
        activePlaybackWebView.evaluateJavaScript("window.__onlyuMini && window.__onlyuMini.enter()") { _, error in
            if let error {
                Log.pip.error("enterMiniplayer failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// Leaves the miniplayer and grows the watch web view back to full screen.
    func exitMiniplayer() {
        diagnostics.appendLog(script: "miniplayer", level: "info", message: "exit from native")
        expandWatch(source: "native-exit")
    }
}

// MARK: - UIGestureRecognizerDelegate

extension BrowserController: UIGestureRecognizerDelegate {
    /// The hidden three-finger double tap and the watch edge-back gesture must not block
    /// YouTube's own taps and scroll gestures. A card drag runs alone, apart from that tap.
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        if let cardPan, gestureRecognizer === cardPan || otherGestureRecognizer === cardPan {
            let other = gestureRecognizer === cardPan ? otherGestureRecognizer : gestureRecognizer
            return (other as? UITapGestureRecognizer)?.numberOfTouchesRequired == 3
        }
        return true
    }
}
