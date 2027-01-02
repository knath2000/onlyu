import UIKit
import WebKit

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
            card.isActive = watchPresentation == .miniplayer
            updatePageIdle()
        }
    }

    private let card: MiniplayerCard
    private(set) var currentWatchVideoId: String?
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

    /// The document in the retained watch web view. It is kept warm after dismiss, hidden behind
    /// browse.
    private enum WatchPage: Equatable {
        /// None, or one whose router hasn't reported yet. The next video needs a hard load.
        case notReady
        /// A document was requested and hasn't committed. The old document's delayed `watchShell`
        /// message must not be mistaken for the new one's, so shell events are ignored until then.
        /// `byPage`: YouTube's router fell back to `location.href`, which native can't capture
        /// as a WKNavigation.
        case loading(byPage: Bool)
        /// Lifecycle JS confirmed that the router can open a video in this document.
        case ready

        var isLoading: Bool { if case .loading = self { return true } else { return false } }
    }
    private var watchPage: WatchPage = .notReady
    private var pendingWatch: PendingWatchRequest? {
        didSet {
            if (pendingWatch == nil) != (oldValue == nil) { updatePageIdle() }
        }
    }
    private var watchRequestSerial = 0
    private var watchCover: WatchLoadingCoverView?

    /// The current hard-loaded target. `prewarm` keeps its own, so a late cancelled prewarm
    /// commit/failure can never reset or reveal a target watch request.
    private var targetNavigation: WKNavigation?

    private let prewarm: WatchPrewarm
    private let homeLoader: HomeLoader
    private var browseURLObservation: NSKeyValueObservation?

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
    private var nativePlayer: NativePlayer!
    /// Onlyu's controls over the page's picture, for what native can't play.
    private var pagePlayer: PagePlayer!
    /// Native takes over from the page's picture in full screen, and carries on there.
    private var nativeGoesFullscreen = false
    private var highResPlayback: NativeHighResPlayback!
    /// The playback tests in Diagnostics.
    private(set) var videoSpike: NativeVideoSpikeHost!
    /// Set by `BrowserModel`: whether a video ending now moves the queue on.
    var onQueueWillAdvance: ((String) -> Bool)?
    /// A video can't play with the phone locked. True if the queue moved on.
    var onQueueBlocked: ((String) -> Bool)?

    init(diagnostics: DiagnosticsStore) {
        self.diagnostics = diagnostics
        let configuration = WebViewConfigurationBuilder.makeConfiguration(scriptLoader: scriptLoader, role: "browse")
        let webView = WKWebView(frame: .zero, configuration: configuration)
        self.webView = webView
        card = MiniplayerCard(rootView: rootView, diagnostics: diagnostics)
        prewarm = WatchPrewarm(diagnostics: diagnostics)
        homeLoader = HomeLoader(webView: webView, diagnostics: diagnostics)
        super.init()
        prewarm.loadShell = { [weak self] in self?.loadPrewarmShell() }
        prewarm.discardShell = { [weak self] in self?.discardPrewarmShell() }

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
        pagePlayer = PagePlayer(webViewProvider: { [weak self] in self?.watchWebView }, diagnostics: diagnostics)
        connectPagePlayer()
        nativePlayer.onWillShow = { [weak self] in
            guard let self else { return }
            self.nativeGoesFullscreen = self.pagePlayer.isFullscreen
            self.pagePlayer.end("native starts")
        }
        nativePlayer.onActivate = { [weak self] in
            self?.nativeAudioHandoff.stop()
            self?.backgroundKeeper.yieldToNative()
        }
        nativePlayer.onBackgroundExit = { [weak self] in self?.backgroundKeeper.takeOverFromNative() }
        nativePlayer.onEnded = { [weak self] event in self?.nativeVideoEnded(event) }
        nativePlayer.onFullscreenChange = { [weak self] in self?.updatePageIdle() }
        nativePlayer.onMinimise = { [weak self] in self?.collapseWatchToMiniplayer() }
        nativePlayer.onPlaying = { [weak self] event in self?.onPlayerEvent?(event) }
        nativePlayer.onStartResolved = { [weak self] in
            self?.maybeRevealWatch(force: false)
            self?.uncoverPlayer()
            self?.keepFullscreen()
        }
        nativePlayer.onPicture = { [weak self] in self?.uncoverPlayer() }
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
        nativePlayer.onBlockedAway = { [weak self] in self?.onQueueBlocked?($0) == true }
        nativePlayer.onPrevious = { [weak self] position in self?.remotePrevious(position: position) }
        nativePlayer.queuedNext = { [weak self] in self?.onQueuePeek?() }
        nativePlayer.onRestoreFromPiP = { [weak self] in self?.expandWatch(source: "pip-restore") }
        backgroundKeeper.isNativeVideoActive = { [weak self] in self?.nativePlayer.ownsPlayback == true }
        NativeHighResPlayback.registerDecoder()
        highResPlayback = NativeHighResPlayback(webViewProvider: { [weak self] in self?.watchWebView },
                                                player: nativePlayer, diagnostics: diagnostics)
        videoSpike = NativeVideoSpikeHost(browser: self, diagnostics: diagnostics)

        let controller = configuration.userContentController
        controller.add(WeakScriptMessageHandler(self), name: WebViewConfigurationBuilder.bridgeName)
        configure(webView, role: "browse")
        // The area a pull uncovers matches the page, not a black band.
        webView.scrollView.backgroundColor = SkeletonStyle.surfaceColor
        // KVO on `url` also follows YouTube's in-page navigation.
        browseURLObservation = webView.observe(\.url, options: [.initial, .new]) { [weak self] _, _ in
            MainActor.assumeIsolated { self?.layoutBrowseWebView() }
        }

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
        homeLoader.beginLaunch()
        loadStartPage()
        nativePlayer.warmUp()
    }

    /// The web view that currently owns playback: the watch web view only while it is presented
    /// (full-screen or miniplayer); when dismissed it is retained but silent, so browse owns
    /// lifecycle/background operations.
    var activePlaybackWebView: WKWebView {
        guard watchPresentation != .hidden, let watchWebView else { return webView }
        return watchWebView
    }

    /// Rests the repeating script timers of a web view nobody can see (page-idle.js): Home
    /// under a fullscreen video, and the video page while no video is shown or native covers it.
    /// While it loads a video it is awake.
    private func updatePageIdle() {
        setPageIdle(webView, watchPresentation == .fullscreen)
        if let watchWebView {
            setPageIdle(watchWebView, watchPresentation == .hidden || (nativePlayer.isFullscreen && pendingWatch == nil))
        }
    }

    private func setPageIdle(_ target: WKWebView, _ idle: Bool) {
        target.evaluateJavaScript("(function(){try{if(window.__onlyuPage)window.__onlyuPage.setIdle(\(idle));}catch(e){}})()", completionHandler: nil)
    }

    @objc private func handleMemoryWarning() {
        if prewarm.cancelIfScheduled("memory-warning") { return }
        guard watchPresentation == .hidden, watchWebView != nil else { return }
        releaseRetainedWatchView(reason: "memory-warning")
    }

    @objc private func handleAppDidEnterBackground() {
        prewarm.cancelIfScheduled("background")
    }

    /// Frees the hidden watch document under memory pressure. The next open cold-loads again.
    /// Also handles a prewarm-only hidden shell (no video open yet).
    private func releaseRetainedWatchView(reason: String) {
        guard let wv = watchWebView, watchPresentation == .hidden else { return }
        let held = prewarm.release() && currentWatchVideoId == nil ? "prewarm shell" : "retained watch view"
        pendingWatch = nil
        watchCover?.endLoading()
        watchCover?.removeFromSuperview()
        wv.evaluateJavaScript("(function(){try{if(window.__onlyuWatch&&window.__onlyuWatch.suspend)window.__onlyuWatch.suspend();}catch(e){}})()", completionHandler: nil)
        wv.stopLoading()
        wv.removeFromSuperview()
        watchWebView = nil
        currentWatchVideoId = nil
        watchPage = .notReady
        targetNavigation = nil
        diagnostics.appendLog(script: "watch", level: "info", message: "released \(held) (\(reason))")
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
                self.homeLoader.launched(self.webView.load(URLRequest(url: Self.startURL)))
            }
        }
    }

    // MARK: Watch web view lifecycle

    private func ensureWatchWebView() -> WKWebView {
        if let existing = watchWebView { return existing }
        let configuration = WebViewConfigurationBuilder.makeConfiguration(scriptLoader: scriptLoader, role: "watch")
        configuration.userContentController.add(WeakScriptMessageHandler(self), name: WebViewConfigurationBuilder.bridgeName)
        configuration.userContentController.add(WeakScriptMessageHandler(highResPlayback),
                                                name: NativeHighResPlayback.tapHandlerName)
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

        card.attach(to: wv, delegate: self)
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
                   hasProgress: Bool = false,
                   source: String = "browse",
                   keepsView: Bool = false) {
        guard Self.isValidVideoId(videoId) else { return }
        videoSpike.watchChanged("open-watch")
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
        if keepsView, NativePlayer.alwaysNative {
            pagePlayer.loadsNext(videoId)
        } else {
            pagePlayer.end("open-\(source)")
        }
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
        let prewarmAtOpen = prewarm.statusText
        prewarm.userOpened()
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
        // Before the page navigates, so that it is held and never plays the video.
        if !swaps {
            nativePlayer.autoStart(videoId: videoId, title: title,
                                   position: NativeStartPosition(link: url.startSeconds, hasProgress: hasProgress))
        }
        if covered { showWatchCover(videoId: videoId, title: title) }
        beginWatchRequest(wv: wv,
                          videoId: videoId,
                          url: url,
                          resetMiniplayer: resetMiniplayer,
                          covered: covered,
                          keepsCard: keepsCard && !swaps,
                          muted: swaps,
                          source: source)
    }

    // MARK: First-open watch prewarm

    private func loadPrewarmShell() -> WKNavigation? {
        let wv = ensureWatchWebView()
        // Place the hidden shell below the opaque browse view: it stays a real, full-size
        // viewport for YouTube's router/layout but is completely covered by browse.
        if wv.superview === rootView {
            rootView.insertSubview(wv, belowSubview: webView)
        }
        wv.frame = rootView.bounds
        watchPresentation = .hidden
        currentWatchVideoId = nil
        watchPage = .notReady
        return wv.load(URLRequest(url: Self.startURL))
    }

    private func discardPrewarmShell() {
        watchPage = .notReady
        targetNavigation = nil
        guard watchPresentation == .hidden, currentWatchVideoId == nil, let wv = watchWebView else { return }
        wv.stopLoading()
        wv.removeFromSuperview()
        watchWebView = nil
    }

    // MARK: Watch navigation coordinator (retained document + reveal gate)

    private func showWatchCover(videoId: String, title: String?) {
        if watchCover == nil { watchCover = WatchLoadingCoverView(frame: rootView.bounds) }
        guard let cover = watchCover else { return }
        cover.beginLoading(videoId: videoId, title: title)
        cover.frame = rootView.bounds
        if cover.superview !== rootView { rootView.addSubview(cover) }
        rootView.bringSubviewToFront(cover)
        updateTopStrip()
    }

    /// The whole cover goes at once.
    private func hideWatchCover() {
        guard let cover = watchCover else { return }
        cover.endLoading()
        cover.removeFromSuperview()
        updateTopStrip()
    }

    /// The page is ready. The thumbnail stays if native has no picture yet.
    private func uncoverPage(animated: Bool, completion: @escaping () -> Void) {
        guard let cover = watchCover, cover.superview != nil else { return completion() }
        cover.uncoverPage(animated: animated) { [weak self] in
            self?.removeCoverIfDone()
            completion()
        }
        uncoverPlayer()
    }

    /// The player's place shows what is under it: native's picture, or the page's player once
    /// native isn't coming.
    private func uncoverPlayer() {
        guard let cover = watchCover, cover.superview != nil else { return }
        if let videoId = currentWatchVideoId {
            if nativePlayer.awaitsPicture(videoId) || pagePlayer.awaitsPicture(videoId) { return }
            // Its controls come over the page's picture in a moment.
            if nativePlayer.failure?.videoId == videoId { return }
        }
        // The page's own player, before the page is ready.
        if cover.coversPage, !nativePlayer.isActive { return }
        cover.uncoverPlayer()
        removeCoverIfDone()
    }

    private func removeCoverIfDone() {
        guard let cover = watchCover, cover.isDone else { return }
        hideWatchCover()
    }

    private func beginWatchRequest(wv: WKWebView,
                                   videoId: String,
                                   url: URL,
                                   resetMiniplayer: Bool,
                                   covered: Bool,
                                   keepsCard: Bool,
                                   muted: Bool,
                                   source: String) {
        watchRequestSerial += 1
        let token = "w\(watchRequestSerial)"
        let request = PendingWatchRequest(token: token, videoId: videoId, url: url, source: source,
                                          covered: covered, keepsCard: keepsCard)
        request.muted = muted
        pendingWatch = request
        if !covered { hideWatchCover() }
        scheduleWatchRevealCheck(token: token, after: 6.0, force: true)

        if watchPage == .ready, wv.url != nil {
            diagnostics.appendLog(script: "watch", level: "debug", message: "route via retained watch page (\(source))")
            request.attached = true
            // Reset the card and navigate in one evaluation to avoid racing its observers.
            let js = "(function(){try{var m=window.__onlyuMini;" +
                "if(\(resetMiniplayer ? "true" : "false") || (\(keepsCard ? "false" : "true") && m && m.isActive && m.isActive())){" +
                "if(!m || !m.exit || !m.exit({silent:true,action:'navigate'}))return false;}" +
                "return !!(window.__onlyuWatch && window.__onlyuWatch.navigate(\(JSLiteral.string(videoId)), \(JSLiteral.string(token)), \(!covered && !muted)))}catch(e){return false}})()"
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
        watchPage = .loading(byPage: false)
        diagnostics.appendLog(script: "watch", level: "debug", message: "document load \(request.videoId)")
        targetNavigation = wv.load(URLRequest(url: request.url))
    }

    /// The new document is ready; arm the token on the route it already loaded so autoplay and
    /// readiness stages flow back without issuing another navigation.
    private func attachPendingWatch(_ request: PendingWatchRequest) {
        guard pendingWatch === request, let wv = watchWebView else { return }
        request.attached = true
        // Before anything plays, so it doesn't compete with native for the connection.
        if nativePlayer.holdsPage(request.videoId) { nativePlayer.holdPage() }
        let js = "(function(){try{return !!(window.__onlyuWatch && window.__onlyuWatch.attach(\(JSLiteral.string(request.videoId)), \(JSLiteral.string(request.token)), \(!request.covered && !request.muted)))}catch(e){return false}})()"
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
    /// With the native player on this video the page is held and won't play, so only its UI
    /// counts; the thumbnail stays over the player until native has a picture or fails.
    private func maybeRevealWatch(force: Bool) {
        guard let request = pendingWatch, !request.didReveal else { return }
        let now = Date()
        if !force {
            guard let uiAt = request.uiAt else { return }
            let videoReady = nativePlayer.holdsPage(request.videoId) || request.playingAt != nil || request.frameAt != nil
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
        uncoverPage(animated: UIApplication.shared.applicationState == .active) { [weak self] in
            guard let self, self.pendingWatch == nil,
                  self.watchPresentation != .hidden,
                  request.token == "w\(self.watchRequestSerial)",
                  let wv = self.watchWebView else { return }
            let js = "(function(){try{return !!(window.__onlyuAudioGate && window.__onlyuAudioGate.release(\(JSLiteral.string(request.token)), \(JSLiteral.string(request.videoId))))}catch(e){return false}})()"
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
        if request.bootRetried, watchPage.isLoading { return }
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
            watchPage = .loading(byPage: true)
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
            if prewarm.isLoading { return }
            applyWatchShellReady(reason: reason, href: href)
        case "router":
            if prewarm.isLoading, pendingWatch == nil {
                prewarm.finish()
                watchPage = .ready
                updatePageIdle()
                diagnostics.appendLog(script: "watch", level: "debug", message: "SPA ready (router \(reason ?? "-")) \(href ?? "-")")
                return
            }
            if let request = pendingWatch, request.hardLoaded, !request.attached {
                // Direct hard-loads may use the router signal early as well; the target-id
                // check on the shell href rejects any stale cancelled-prewarm message.
                let shellVideoId = href.flatMap { URL(string: $0) }?.videoIDParameter
                guard shellVideoId == request.videoId else {
                    diagnostics.appendLog(script: "watch", level: "debug", message: "ignored stale shell router \(href ?? "-") while waiting for \(request.videoId)")
                    return
                }
                applyWatchShellReady(reason: "router \(reason ?? "-")", href: href)
            }
        default:
            return
        }
    }

    private func applyWatchShellReady(reason: String?, href: String?) {
        if let request = pendingWatch, request.hardLoaded, !request.attached {
            // A hard-loaded request is attached only to the document already sitting at its
            // target video. This rejects any late shell message from the document being replaced.
            let shellVideoId = href.flatMap { URL(string: $0) }?.videoIDParameter
            guard shellVideoId == request.videoId else {
                diagnostics.appendLog(script: "watch", level: "debug", message: "ignored stale shell \(href ?? "-") while waiting for \(request.videoId)")
                return
            }
        }
        watchPage = .ready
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
              let videoId = URL(string: href)?.videoIDParameter else { return }
        let js = "(function(){try{return !!(window.__onlyuAudioGate && window.__onlyuAudioGate.release('', \(JSLiteral.string(videoId))))}catch(e){return false}})()"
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

    /// Miniplayer activated (chevron in the watch web view): shrink the watch web view to the
    /// card frame over the untouched browse web view. No navigation → playback is untouched.
    func collapseWatchToMiniplayer() {
        guard let wv = watchWebView, watchPresentation != .miniplayer else { return }
        watchPresentation = .miniplayer
        hideWatchCover()
        rootView.bringSubviewToFront(wv)
        // Still loading, it lands on the card once it's ready.
        nativePlayer.setCard(true)
        pagePlayer.setCard(true)
        let target = card.frame
        UIView.animate(withDuration: 0.24, delay: 0, options: [.curveEaseInOut, .allowUserInteraction]) {
            self.card.place()
        }
        diagnostics.appendLog(script: "watch", level: "info", message: "miniplayer card frame \(Int(target.width))x\(Int(target.height))")
    }

    /// Tapping the card: grow the same watch web view (still on its watch page) back to full screen.
    func expandWatch(source: String = "native") {
        guard let wv = watchWebView, watchPresentation != .fullscreen else { return }
        watchPresentation = .fullscreen
        rootView.bringSubviewToFront(wv)
        nativePlayer.setCard(false)
        pagePlayer.setCard(false)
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
        if pendingWatch != nil || (nativePlayer.isLoading && !nativePlayer.isActive) {
            retry(attemptsLeft)
            return
        }
        // It began while this waited.
        if nativePlayer.isActive {
            collapseWatchToMiniplayer()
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
        let js = "(function(){try{return !!(window.__onlyuTabs && window.__onlyuTabs.select(\(JSLiteral.string(tab))))}catch(e){return false}})()"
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
        videoSpike.watchChanged("watch-closed")
        nativePlayer.clearFailure()
        nativePlayer.exit(reason: "watch-closed", resume: .none)
        pagePlayer.end("watch-closed", releasesPage: true)
        pendingWatch = nil
        hideWatchCover()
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
            if webView.url?.host == nil || webView.url?.isYouTube == true {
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
        homeLoader.topInset = inset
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
        // In the page's full screen the web view is in another view controller.
        guard let wv = watchWebView, pagePlayer?.isFullscreen != true else { return }
        switch watchPresentation {
        case .fullscreen:
            wv.frame = rootView.bounds
            wv.layer.cornerRadius = 0
        case .miniplayer:
            card.layout()
        case .hidden:
            // Keep the retained document at its last full-screen size behind browse.
            wv.frame = rootView.bounds
        }
        if let cover = watchCover, cover.superview === rootView {
            cover.frame = rootView.bounds
            if watchPresentation != .hidden { rootView.bringSubviewToFront(cover) }
        }
        videoSpike?.refreshOverlayRect()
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
           let videoId = url.watchPageVideoID {
            decisionHandler(.cancel)
            openWatch(videoId: videoId, href: "/watch?\(url.query ?? "v=\(videoId)")", source: "browse-navigation")
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        homeLoader.didCommit(navigation)
        // A new document starts with its header showing.
        if webView === self.webView { browseTopView.setHeader(visible: true, mode: "") }
        if webView === watchWebView {
            // A prewarm navigation that commits after it was cancelled/superseded must never
            // clear the target's pending-commit guard or reset its request.
            if prewarm.owns(navigation) {
                if !prewarm.isLoading {
                    diagnostics.appendLog(script: "watch", level: "debug", message: "ignored stale prewarm commit")
                }
                return
            }
            if let targetNavigation, navigation === targetNavigation {
                watchPage = .notReady
                pendingWatch?.attached = false
                pendingWatch?.hardLoaded = true
                return
            }
            // YouTube's router loaded the document itself; `handleWatchStage` already marked the
            // request hard-loaded. The reveal cap may have consumed that request, but the new
            // document's shell message (which opens its audio gate) must still be heard.
            if watchPage == .loading(byPage: true) {
                watchPage = .notReady
                return
            }
            diagnostics.appendLog(script: "watch", level: "debug", message: "ignored unexpected watch commit")
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        diagnostics.notePageFinished(url: webView.url?.absoluteString)
        if webView === self.webView {
            prewarm.attempt()
            homeLoader.didFinish(navigation)
        }
        if webView === watchWebView, let videoId = webView.url?.watchPageVideoID {
            currentWatchVideoId = videoId
        }
        // A new document always starts awake.
        updatePageIdle()
    }

    private func handleWatchNavigationFailure(navigation: WKNavigation?, error: Error) {
        if prewarm.owns(navigation) {
            prewarm.navigationFailed(error)
            return
        }
        guard let request = pendingWatch else { return }
        // The boot retry cancels the load it replaces; that is not a failure.
        let nsError = error as NSError
        if request.bootRetried, nsError.domain == NSURLErrorDomain, nsError.code == NSURLErrorCancelled { return }
        if watchPage.isLoading { watchPage = .notReady }
        maybeRevealWatch(force: true)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        Log.web.error("navigation failed: \(error.localizedDescription, privacy: .public)")
        diagnostics.appendLog(script: "web", level: "error", message: "navigation failed: \(error.localizedDescription)")
        homeLoader.didFail(navigation)
        if webView === watchWebView {
            handleWatchNavigationFailure(navigation: navigation, error: error)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // Before the early returns: a cancelled load must still remove the cover.
        homeLoader.didFail(navigation)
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
            nativePlayer.pageLost()
            watchPage = .notReady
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
        if webView === self.webView, let videoId = url.watchPageVideoID {
            openWatch(videoId: videoId, href: "/watch?\(url.query ?? "v=\(videoId)")", source: "browse-popup")
            return nil
        }
        Log.web.info("popup loaded in same web view: \(url.host ?? "-", privacy: .public)")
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
            Log.bridge.error("undecodable bridge payload: \(String(describing: type(of: message.body)), privacy: .public)")
            return
        }
        diagnostics.record(bridgeMessage)

        switch bridgeMessage {
        case let .openWatch(videoId, href, title, thumbnailURL, hasProgress):
            openWatch(videoId: videoId, href: href, title: title, thumbnailURL: thumbnailURL,
                      hasProgress: hasProgress, source: "browse-tap")
        case let .watchShell(state, reason, href):
            if fromWatch, !watchPage.isLoading {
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
                if nativePlayer.holdsPage(id) { nativePlayer.holdPage() } else { pagePlayer.keepPage(id) }
                pageShows(id)
            }
            #if ONLYU_NATIVE_VIDEO_SPIKE
            if nativePlayer.isOffForTest { break }
            #endif
            if event.event == "ended" { backgroundKeeper?.holdForNextVideo() }
            if event.event == "playing" { backgroundKeeper?.nextVideoStarted() }
            onPlayerEvent?(event)
        case let .nativeAudio(message):
            if fromWatch, !nativePlayer.isActive { nativeAudioHandoff?.handle(message) }
        case let .nativeVideo(message):
            if fromWatch { videoSpike.handle(message) }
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
        let js = "(function(){try{if(navigator.onLine===false)return 'offline';return window.__onlyuQueue.probe(\(JSLiteral.string(id)));}catch(e){return 'loading'}})()"
        let value = try? await wv.evaluateJavaScript(js)
        let probe = (value as? String).flatMap(QueueProbe.init(rawValue:)) ?? .loading
        // A video YouTube doesn't have is skipped. Otherwise the queue waits for the web player,
        // which takes over once the app is in front.
        if handingOver { return probe == .failed ? .failed : .ready }
        return probe
    }
}

#if ONLYU_NATIVE_VIDEO_SPIKE
// MARK: - Test W

extension BrowserController {
    /// A new page, without the native player or the queue.
    func openForPageDataTest(_ videoId: String, stream: HighResStream) {
        closePageDataTest()
        nativePlayer.isOffForTest = true
        highResPlayback.testStream = stream
        openWatch(videoId: videoId, source: Self.queueSource)
    }

    func endPageDataTest() {
        closePageDataTest()
        nativePlayer.isOffForTest = false
        highResPlayback.testStream = nil
    }

    private func closePageDataTest() {
        dismissWatch(source: "page-data-test")
        releaseRetainedWatchView(reason: "page-data-test")
    }
}
#endif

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
            guard watchPresentation == .fullscreen else { return }
            if message.videoId == nativePlayer.videoId { nativePlayer.setFullscreen(true) }
            else if message.videoId == pagePlayer.videoId { pagePlayer.setFullscreen(true) }
        case "rect":
            if message.videoId == nativePlayer.videoId { nativePlayer.updateRect(message) }
            else if message.videoId == pagePlayer.videoId { pagePlayer.updateRect(message) }
        case "page":
            pagePlayer.update(message)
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
        let pageMoved = pagePlayer.isActive && pagePlayer.videoId != videoId
        if pageMoved { pagePlayer.loadsNext(videoId) }
        nativePlayer.autoStart(videoId: videoId)
        if pageMoved, !nativePlayer.ownsPlayback {
            // Native was tried for this video before. The page plays on.
            pagePlayer.start(videoId: videoId, playing: true)
            pagePlayer.took(videoId)
        }
    }

    private func connectPagePlayer() {
        pagePlayer.onPicture = { [weak self] in self?.uncoverPlayer() }
        pagePlayer.onMinimise = { [weak self] in
            guard let self else { return }
            self.cardRequestSerial += 1
            // The page decides whether its video can be a card; one that can't is closed.
            self.shrinkWatch(for: "card", serial: self.cardRequestSerial, attemptsLeft: 2)
        }
        pagePlayer.onNext = { [weak self] in self?.remoteNext() }
        pagePlayer.onPrevious = { [weak self] position in self?.remotePrevious(position: position) }
        pagePlayer.onCardExpand = { [weak self] in self?.expandWatch(source: "page-card") }
        pagePlayer.onCardClose = { [weak self] in self?.dismissWatch(source: "miniplayer-close") }
        pagePlayer.isCardShown = { [weak self] in self?.watchPresentation == .miniplayer }
        pagePlayer.queuedNext = { [weak self] in self?.onQueuePeek?() }
        pagePlayer.queueAdvances = { [weak self] in self?.onQueueWillAdvance?($0) == true }
        pagePlayer.onReturnPage = { [weak self] in
            guard let self, let wv = self.watchWebView else { return }
            self.rootView.addSubview(wv)
            wv.frame = self.rootView.bounds
            self.updateTopStrip()
        }
    }

    private func keepFullscreen() {
        guard nativeGoesFullscreen else { return }
        nativeGoesFullscreen = false
        // Once the page's full screen view has gone.
        DispatchQueue.main.async { [weak self] in self?.nativePlayer.setFullscreen(true) }
    }

    /// The web player takes over this video, after native failed. The page may still be loading
    /// it, so this is tried for a while, and stays held until then.
    private func resumeWeb(videoId: String, time: Double?, rate: Float?, playing: Bool, attemptsLeft: Int = 30) {
        guard Self.isValidVideoId(videoId), currentWatchVideoId == videoId, watchPresentation != .hidden,
              !nativePlayer.ownsPlayback, let wv = watchWebView else { return }
        if attemptsLeft == 30 {
            diagnostics.appendLog(script: "watch", level: "info",
                                  message: "web player takes over \(videoId) playing=\(playing ? 1 : 0)")
            // With the setting off the user has chosen the web player.
            if NativePlayer.alwaysNative { pagePlayer.start(videoId: videoId, playing: playing) }
            // The page should show, ready or not.
            maybeRevealWatch(force: true)
            if watchPresentation == .miniplayer { restoreMiniplayerCard(token: "w\(watchRequestSerial)") }
        }
        // A negative time or rate leaves the page's own.
        let js = "(function(){try{if(window.__onlyuAudioGate)window.__onlyuAudioGate.open();" +
            "var p=window.__onlyuNativePlayer;" +
            "return !!p.snapshot(\(JSLiteral.string(videoId)))&&" +
            "p.restore(\(JSLiteral.string(videoId)),\(time ?? -1),\(playing),\(rate ?? -1),\(pagePlayer.videoId == videoId));}catch(e){return false}})()"
        wv.evaluateJavaScript(js) { [weak self] result, _ in
            guard (result as? Bool) != true else {
                self?.pagePlayer.took(videoId)
                return
            }
            guard attemptsLeft > 1 else {
                // Let the page's own controls work.
                if self?.pagePlayer.videoId == videoId { self?.pagePlayer.end("no answer from the page") }
                self?.diagnostics.appendLog(script: "watch", level: "warn", message: "web player didn't take \(videoId)")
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
        if let id = nativePlayer.upNextId ?? pagePlayer.upNextId, Self.isValidVideoId(id) {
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
        let other: UIGestureRecognizer
        if card.isDragGesture(gestureRecognizer) {
            other = otherGestureRecognizer
        } else if card.isDragGesture(otherGestureRecognizer) {
            other = gestureRecognizer
        } else {
            return true
        }
        return (other as? UITapGestureRecognizer)?.numberOfTouchesRequired == 3
    }
}
