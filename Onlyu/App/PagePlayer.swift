import UIKit
import WebKit

/// Onlyu's controls over the page's own picture, for what `NativePlayer` can't play: live videos,
/// copy-protected ones, and any video whose stream and page data both failed. The page's video plays and
/// its own sound, lock screen and background code stay in charge; this only shows the controls and passes
/// on what they ask for. Page half: `Scripts/native-player.js`, state `page`.
@MainActor
final class PagePlayer: NSObject {
    private let webViewProvider: () -> WKWebView?
    private let diagnostics: DiagnosticsStore
    private let page: PlayerPage
    private let stage: PlayerStage

    private(set) var videoId: String?
    /// Native is trying this video first; the controls of the one before stay up meanwhile.
    private var awaitsNative = false
    private var model: NativePlayerModel?
    private(set) var hasPicture = false
    /// Bumped with every video, so an answer about an earlier one is ignored.
    private var serial = 0
    private var hasEnded = false
    private var seekTarget: Double?
    private var pictureTask: Task<Void, Never>?
    private var detailsTask: Task<Void, Never>?
    private var countdownTask: Task<Void, Never>?
    private var likeTask: Task<Void, Never>?

    var isActive: Bool { videoId != nil }
    /// The page's suggestion, which "next" may not find in the page any more.
    var upNextId: String? { awaitsNative ? nil : model?.upNext?.id }
    var isFullscreen: Bool { stage.isFullscreen }
    /// It shows this video but the page has no picture of it yet.
    func awaitsPicture(_ videoId: String) -> Bool { self.videoId == videoId && !awaitsNative && !hasPicture }

    var onPicture: (() -> Void)?
    var onMinimise: (() -> Void)?
    var onNext: (() -> Void)?
    var onPrevious: ((Double) -> Void)?
    var onCardExpand: (() -> Void)?
    var onCardClose: (() -> Void)?
    /// Full screen ended: the web view goes back under `BrowserController`'s root view.
    var onReturnPage: (() -> Void)?
    var isCardShown: () -> Bool = { false }
    /// The queue's next video: "" if it picks only then, nil if there is none.
    var queuedNext: (() -> String?)?
    /// Whether the queue moves on after this video.
    var queueAdvances: ((String) -> Bool)?

    init(webViewProvider: @escaping () -> WKWebView?, diagnostics: DiagnosticsStore) {
        self.webViewProvider = webViewProvider
        self.diagnostics = diagnostics
        page = PlayerPage(webView: webViewProvider)
        stage = PlayerStage(identifier: "onlyu-page-player", webView: webViewProvider)
        super.init()
        stage.onFullscreenChange = { [weak self] in self?.followRect() }
    }

    private func log(_ message: String, level: String = "info") {
        diagnostics.appendLog(script: "page-player", level: level, message: message)
    }

    // MARK: Start and end

    /// Shows the controls at once; `took` follows when the page has the video.
    func start(videoId: String, playing: Bool) {
        guard videoId.isYouTubeVideoID else { return }
        if model == nil {
            guard open() else { return log("no view to show the controls in", level: "warn") }
        }
        guard let model else { return }
        begin(videoId)
        awaitsNative = false
        model.isPlaying = playing
        if stage.isFullscreen { page.call("fillScreen(true)") }
        model.showControls()
        log("controls over the page's picture of \(videoId)")
        let serial = serial
        // What is there shows in any case: a page that says nothing may be asking something.
        pictureTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(8))
            guard !Task.isCancelled, let self, serial == self.serial, !self.hasPicture else { return }
            self.showPicture()
        }
    }

    private func open() -> Bool {
        let model = NativePlayerModel()
        model.features.isPagePicture = true
        // Picked for AVPlayer; the page's own choice is Auto.
        model.picksHigher = false
        if let host = webViewProvider()?.superview {
            stage.rect = PlayerStage.expectedRect(width: host.bounds.width)
        }
        guard stage.open(model: model, controls: self, picture: nil) else { return false }
        self.model = model
        stage.container?.onlyCorner = { [weak model] in
            guard let model, model.features.onlyChevron, !model.isCard else { return nil }
            return NativePlayerOverlay.chevronArea(model.isFullscreen ? model.insets : .zero)
        }
        if isCardShown() { setCard(true) }
        return true
    }

    /// Another video is opening, which native tries first. The controls stay where they are, so
    /// that YouTube's don't show in between.
    func loadsNext(_ videoId: String) {
        guard isActive, videoId.isYouTubeVideoID else { return }
        begin(videoId)
        awaitsNative = true
        // Its own controls are hidden until native has started.
        model?.features.needsPage = false
        stage.closeSheet()
    }

    private func begin(_ videoId: String) {
        serial += 1
        cancelTasks()
        if self.videoId != videoId {
            model?.clearVideo()
            model?.features.isLive = false
            model?.speed = 1
            model?.loops = false
        }
        self.videoId = videoId
        model?.isBuffering = true
        model?.queuedNext = queuedNext?()
        hasPicture = false
        hasEnded = false
        seekTarget = nil
    }

    private func cancelTasks() {
        pictureTask?.cancel()
        detailsTask?.cancel()
        likeTask?.cancel()
        cancelUpNext()
    }

    /// The page has the video and plays it.
    func took(_ videoId: String) {
        guard self.videoId == videoId, !awaitsNative else { return }
        followRect()
        let serial = serial
        detailsTask = Task { [weak self] in
            for delay in [0.0, 1.5, 4.0] {
                try? await Task.sleep(for: .seconds(delay))
                guard !Task.isCancelled, let self, serial == self.serial else { return }
                let details = await self.page.details(of: videoId)
                guard !Task.isCancelled, serial == self.serial, let model = self.model else { return }
                if let details { model.show(details) }
                self.loadMenu()
            }
        }
    }

    /// Takes the controls away. `releasesPage`: YouTube's own come back.
    func end(_ reason: String, releasesPage: Bool = false) {
        guard isActive else { return }
        log("controls removed (\(reason))")
        serial += 1
        cancelTasks()
        let wasFullscreen = stage.isFullscreen
        // Before the full screen view goes, which the web view is in.
        if wasFullscreen { onReturnPage?() }
        stage.close()
        model = nil
        videoId = nil
        awaitsNative = false
        hasPicture = false
        if wasFullscreen { page.call("fillScreen(false)") }
        if releasesPage { page.call("setState('idle')") }
    }

    /// A page that reloaded has forgotten that the controls are over it.
    func keepPage(_ videoId: String) {
        guard self.videoId == videoId, !awaitsNative else { return }
        page.call("keepPage()")
        if stage.isFullscreen { page.call("fillScreen(true)") }
    }

    // MARK: What the page says

    func update(_ message: NativePlayerMessage) {
        guard let model, !awaitsNative, message.videoId == videoId else { return }
        let needs = message.needs == true
        if model.features.needsPage != needs {
            model.features.needsPage = needs
            log(needs ? "the page has something to ask; its own buttons are free" : "controls are back")
            if needs { stage.closeSheet() } else { model.showControls() }
        }
        model.features.isLive = message.live == true
        if let title = message.title, !title.isEmpty { model.title = title }
        if let channel = message.channel, !channel.isEmpty { model.channel = channel }
        seekTarget = nil
        model.time = message.time ?? model.time
        model.duration = message.duration ?? 0
        model.buffered = message.buffered ?? 0
        let wasPlaying = model.isPlaying
        model.isPlaying = message.playing == true
        model.isBuffering = message.waiting == true || (!hasPicture && message.picture != true)
        if let rate = message.rate, rate > 0, !model.isFast { model.speed = Float(rate) }
        model.isPiP = message.pip == true
        model.pipPossible = message.picture == true && !needs
        if model.isPlaying, !wasPlaying { model.scheduleHide() }
        if !model.isPlaying, wasPlaying, message.ended != true { model.showControls() }
        if message.picture == true || needs { showPicture() }
        if model.upNext == nil, let next = message.next, next.isYouTubeVideoID {
            model.upNext = VideoSuggestion(id: next, title: "")
        }
        if message.ended == true { ended() } else if hasEnded { resumed() }
    }

    private func showPicture() {
        guard !hasPicture else { return }
        hasPicture = true
        pictureTask?.cancel()
        onPicture?()
    }

    private func ended() {
        guard !hasEnded, let videoId, let model else { return }
        hasEnded = true
        model.hasEnded = true
        model.showControls()
        switch VideoEnd.after(queueAdvances: queueAdvances?(videoId) == true, autoplay: model.autoplay) {
        case .queue, .stay: break
        case .upNext: startUpNext()
        }
    }

    private func resumed() {
        hasEnded = false
        model?.hasEnded = false
        cancelUpNext()
    }

    private func startUpNext() {
        let serial = serial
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

    /// Where the player is on the page.
    func updateRect(_ message: NativePlayerMessage) {
        // The card's page layout is not where the player goes back to.
        guard !isCardShown(), !stage.isFullscreen else { return }
        stage.place(message)
    }

    /// The page measures its player only while that is where the controls go.
    private func followRect() {
        guard isActive else { return }
        page.call("followRect(\(!stage.isFullscreen && model?.isCard != true))")
    }

    func setCard(_ card: Bool) {
        guard let model, model.isCard != card else { return }
        if card { setFullscreen(false) }
        stage.setCard(card)
        model.isCard = card
        followRect()
        if !card { model.showControls() }
    }

    // MARK: Asking the page

    private func ask(_ name: String, _ value: String = "0") {
        guard let videoId, !awaitsNative else { return }
        page.call("control('\(videoId)','\(name)',\(value))") { [weak self] result in
            if result as? Bool != true { self?.log("the page didn't do \(name)", level: "warn") }
        }
    }

    private struct Menu: Decodable {
        var qualities: [Int]
        var quality: Int
        var playing: Int
        var captions: [String]
        /// -1 is off.
        var caption: Int
    }

    private func loadMenu() {
        guard let videoId else { return }
        let serial = serial
        Task { [weak self] in
            guard let data = await self?.page.text("menu('\(videoId)')")?.data(using: .utf8),
                  let menu = try? JSONDecoder().decode(Menu.self, from: data),
                  let self, serial == self.serial, let model = self.model else { return }
            model.highQualities = menu.qualities
            model.quality = menu.quality
            model.playingHeight = menu.playing
            model.captions = menu.captions
            model.caption = menu.caption >= 0 ? menu.caption : nil
        }
    }

    private func seek(to time: Double) {
        guard let model, model.features.canSeek else { return }
        let target = model.duration > 0 ? min(max(0, time), model.duration) : max(0, time)
        resumed()
        ask("seek", "\(target)")
        seekTarget = target
        model.time = target
    }
}

// MARK: - Overlay controls

extension PagePlayer: NativePlayerControls {
    func togglePlay() {
        guard let model else { return }
        let plays = !model.isPlaying
        if plays { resumed() }
        ask(plays ? "play" : "pause")
        model.isPlaying = plays
        model.showControls()
    }

    func skip(by seconds: Double) { seek(to: (seekTarget ?? model?.time ?? 0) + seconds) }

    func beginScrub() {
        model?.scrubTime = model?.time
        model?.showControls()
    }

    func scrub(to time: Double) {
        model?.scrubTime = time
        model?.updatePreview(at: time)
    }

    func endScrub(at time: Double) {
        model?.scrubTime = nil
        model?.preview = nil
        seek(to: time)
        model?.showControls()
    }

    func holdFast(_ held: Bool) {
        guard let model, held != model.isFast, !held || model.isPlaying else { return }
        ask("speed", held ? "2" : "\(model.speed)")
        model.isFast = held
        if held { model.hideControls() }
    }

    func previousVideo() {
        onPrevious?(model?.time ?? 0)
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

    func togglePiP() { ask("pip") }

    func toggleFullscreen() { setFullscreen(!stage.isFullscreen) }

    func setFullscreen(_ enter: Bool) {
        guard let model, let webView = webViewProvider(), enter != stage.isFullscreen else { return }
        if enter {
            page.call("fillScreen(true)")
            guard stage.enterFullscreen(page: webView, onLayout: { [weak self] insets, landscape in
                self?.model?.insets = insets
                self?.model?.isLandscape = landscape
            }) else { return page.call("fillScreen(false)") }
            model.queuedNext = queuedNext?()
            refreshLike()
        } else {
            guard stage.leaveFullscreen(returnPage: { [weak self] in self?.onReturnPage?() }) else { return }
            page.call("fillScreen(false)")
            model.isLandscape = false
        }
        model.isFullscreen = enter
        model.showControls()
        log(enter ? "full screen" : "inline")
    }

    func toggleCaptions() {
        guard let model, !model.captions.isEmpty else { return }
        selectCaption(model.caption == nil ? 0 : nil)
        model.showControls()
    }

    func selectCaption(_ index: Int?) {
        ask("caption", "\(index ?? -1)")
        model?.caption = index
    }

    func toggleAutoplay() {
        guard let model else { return }
        model.autoplay.toggle()
        UserDefaults.standard.set(model.autoplay, forKey: NativePlayerModel.autoplayKey)
        if !model.autoplay { cancelUpNext() }
        model.showControls()
    }

    func showSheet(_ kind: NativePlayerSheet) {
        guard let model else { return }
        loadMenu()
        stage.showSheet(kind, model: model, controls: self)
        model.showControls()
    }

    func setSpeed(_ speed: Float) {
        ask("speed", "\(speed)")
        model?.speed = speed
    }

    func setQuality(_ height: Int) {
        ask("quality", "\(height)")
        model?.quality = height
    }

    func setLoop(_ loop: Bool) {
        ask("loop", "\(loop)")
        model?.loops = loop
        if loop { cancelUpNext() }
    }

    func setLocked(_ locked: Bool) {
        model?.isLocked = locked
        model?.showControls()
    }

    func useWebPlayer() { end("web-button", releasesPage: true) }

    func setAlwaysNative(_ always: Bool) {
        UserDefaults.standard.set(always, forKey: NativeStartPolicy.settingKey)
        model?.alwaysNative = always
    }

    private func refreshLike() {
        guard let videoId else { return }
        page.call("currentLike('\(videoId)')") { [weak self] result in
            guard let self, videoId == self.videoId, let state = result as? String else { return }
            self.model?.likeState = state
        }
    }

    /// As with native: if the page never shows the change, full screen is left so that whatever it
    /// is asking can be seen.
    func rate(_ like: Bool) {
        guard let videoId else { return }
        let serial = serial
        model?.showControls()
        likeTask?.cancel()
        likeTask = Task { [weak self] in
            let state = await self?.page.rate(videoId, like: like)
            guard !Task.isCancelled, let self, serial == self.serial else { return }
            if let state {
                self.model?.likeState = state
            } else {
                self.log("rating not confirmed", level: "warn")
                self.setFullscreen(false)
            }
        }
    }

    func openPanel(_ panel: NativePlayerPanel) {
        guard let videoId else { return }
        setFullscreen(false)
        page.call("openPanel('\(videoId)','\(panel.rawValue)')") { [weak self] result in
            if result as? Bool != true { self?.log("no \(panel.rawValue) button on the page", level: "warn") }
        }
    }

    // Only AVPlayer has these, and `PlayerFeatures` hides them.
    func setHigherQuality() {}
    func setDataSaver() {}
    func selectAudio(_ index: Int) {}
    func setVoiceBoost(_ on: Bool) {}
    func setZoomed(_ zoomed: Bool) {}
}
