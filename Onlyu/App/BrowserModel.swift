import Combine
import Foundation

/// Owns the long-lived objects for the single browser scene: the web view controller,
/// its diagnostics store and the native queue. Created once by `ContentView`.
@MainActor
final class BrowserModel: ObservableObject {
    let diagnostics: DiagnosticsStore
    let browser: BrowserController
    let queue = QueueStore()

    /// Presented by the hidden three-finger double tap (docs/SETUP.md).
    @Published var isDiagnosticsPresented = false
    /// Presented by the queue pill / queue actions; drives `QueuePanelView` (Phase 5).
    @Published var isQueuePresented = false
    /// Selected destination in the native pinned bottom tab bar (reported by `tab-bar.js`).
    @Published var activeTab: OnlyuTab = .home
    /// Signed-in avatar URL for the You tab, reported by the browse view's pivot bar.
    @Published var avatarURL: URL?

    /// Guards against a duplicated `ended` event advancing the queue twice.
    private var lastEndedVideoId: String?

    init() {
        let diagnostics = DiagnosticsStore()
        self.diagnostics = diagnostics
        browser = BrowserController(diagnostics: diagnostics)
        browser.onHiddenDiagnosticsGesture = { [weak self] in
            self?.isDiagnosticsPresented = true
        }
        browser.onQueueAdd = { [weak self] command in
            self?.handleQueueAdd(command)
        }
        browser.onPlayerEvent = { [weak self] event in
            self?.handlePlayerEvent(event)
        }
        browser.onTabState = { [weak self] active, avatar in
            guard let self else { return }
            if let active, let tab = OnlyuTab(rawValue: active), self.activeTab != tab {
                self.activeTab = tab
            }
            let url = (avatar?.isEmpty == false) ? URL(string: avatar!) : nil
            if self.avatarURL != url { self.avatarURL = url }
        }
    }

    func reload() {
        browser.webView.reload()
    }

    /// Taps a destination in the native bottom tab bar.
    func selectTab(_ tab: OnlyuTab) {
        browser.selectTab(tab.rawValue)
    }

    // MARK: Phase 0 native video spike (diagnostics-only)

    func runNativeVideoSpike(mode: String, videoId: String) {
        browser.runNativeVideoSpike(mode: mode, videoId: videoId)
    }

    func stopNativeVideoSpike() {
        browser.stopNativeVideoSpike()
    }

    func nativeVideoSpikeVideoId() -> String {
        browser.nativeVideoSpikeVideoId()
    }

    // MARK: Queue (Phase 5)

    private func handleQueueAdd(_ command: QueueCommand) {
        let video = QueueVideo(command.video)
        let nowPlaying = command.nowPlaying.map(QueueVideo.init)
        let placement: QueueStore.Placement = command.action == .addNext ? .next : .last
        let result = queue.add(video, placement: placement, nowPlaying: nowPlaying)
        diagnostics.appendLog(
            script: "queue",
            level: "info",
            message: "\(command.action.rawValue) \"\(result.item.title)\" → \(queue.positionText)"
        )
        if result.startPlayback {
            // Queue was empty and nothing was playing: start the first item right away.
            browser.playVideo(id: result.item.videoId)
        }
    }

    private func handlePlayerEvent(_ event: PlayerEvent) {
        let videoId = event.videoId?.isEmpty == false ? event.videoId : nil

        switch event.event {
        case "ended":
            handleEnded(videoId: videoId)
        case "playing", "videoChanged":
            if let videoId, queue.isActive {
                queue.syncCurrent(videoId: videoId)
            }
            lastEndedVideoId = nil
        default:
            break
        }
    }

    private func handleEnded(videoId: String?) {
        guard queue.isActive, let current = queue.currentItem else { return }
        // Only advance when the video that ended is the queue's current item. If the user
        // wandered off to YouTube's own autoplay/recommendations, leave them alone.
        if let videoId, videoId != current.videoId { return }
        if let videoId, videoId == lastEndedVideoId { return }

        lastEndedVideoId = current.videoId
        if let next = queue.advanceAfterEnded(videoId: current.videoId) {
            diagnostics.appendLog(
                script: "queue",
                level: "info",
                message: "auto-advance → \"\(next.title)\" (\(queue.positionText))"
            )
            browser.playVideo(id: next.videoId)
        } else {
            // Queue exhausted: clear it and let YouTube's own autoplay continue.
            diagnostics.appendLog(script: "queue", level: "info", message: "queue finished")
            queue.clear()
        }
    }

    /// Taps a row in the queue panel: make it current and start it in the web player.
    func playQueueItem(_ item: QueueItem) {
        queue.play(itemID: item.id)
        browser.playVideo(id: item.videoId)
        isQueuePresented = false
    }

    func clearQueue() {
        queue.clear()
        lastEndedVideoId = nil
    }
}
