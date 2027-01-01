import Combine
import Foundation

/// Owns the long-lived objects for the single browser scene: the web view controller,
/// its diagnostics store and the native queue. Created once by `ContentView`.
@MainActor
final class BrowserModel: ObservableObject {
    let diagnostics: DiagnosticsStore
    let browser: BrowserController
    let queue: QueueStore
    private let queueCoordinator: QueueCoordinator

    /// Presented by the hidden three-finger double tap (docs/SETUP.md).
    @Published var isDiagnosticsPresented = false
    /// Presented by the queue pill / queue actions; drives `QueuePanelView` (Phase 5).
    @Published var isQueuePresented = false
    /// Selected destination in the native pinned bottom tab bar (reported by `tab-bar.js`).
    @Published var activeTab: OnlyuTab = .home
    /// Signed-in avatar URL for the You tab, reported by the browse view's pivot bar.
    @Published var avatarURL: URL?

    init() {
        let diagnostics = DiagnosticsStore()
        self.diagnostics = diagnostics
        browser = BrowserController(diagnostics: diagnostics)
        queue = QueueStore()
        queueCoordinator = QueueCoordinator(store: queue) { level, message in
            diagnostics.appendLog(script: "queue", level: level, message: message)
        }
        queueCoordinator.host = browser
        browser.onHiddenDiagnosticsGesture = { [weak self] in
            self?.isDiagnosticsPresented = true
        }
        browser.onQueueAdd = { [weak self] command in
            self?.queueCoordinator.add(command)
        }
        browser.onQueueNext = { [weak self] in
            self?.queueCoordinator.next() ?? false
        }
        browser.onQueuePeek = { [weak self] in
            self?.queue.nextPreview
        }
        browser.onQueuePrevious = { [weak self] position in
            self?.queueCoordinator.previous(position: position) ?? false
        }
        browser.onQueueBlocked = { [weak self] in self?.queueCoordinator.blocked($0) == true }
        browser.onQueueWillAdvance = { [weak self] videoId in
            self?.queueCoordinator.willAdvance(after: videoId) ?? false
        }
        browser.onPlayerEvent = { [weak self] event in
            self?.queueCoordinator.handle(event)
        }
        browser.onUserOpen = { [weak self] video in
            self?.queueCoordinator.userOpened(video)
        }
        browser.onWatchClosed = { [weak self] in
            self?.queueCoordinator.watchClosed()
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
        browser.videoSpike.run(mode: mode, videoId: videoId)
    }

    func stopNativeVideoSpike() {
        browser.videoSpike.stop()
    }

    func nativeVideoSpikeVideoId() -> String {
        browser.currentWatchVideoId ?? ""
    }

    // MARK: Queue (Phase 5)

    /// Tapping the row that is already playing just closes the panel.
    func selectQueueItem(_ item: QueueItem) {
        queueCoordinator.select(item)
        isQueuePresented = false
    }

    func playQueueItem(_ item: QueueItem) {
        queueCoordinator.play(item)
        isQueuePresented = false
    }

    func clearQueue() {
        queueCoordinator.clear()
    }
}
