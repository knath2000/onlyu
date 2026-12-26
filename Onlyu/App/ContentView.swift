import SwiftUI

/// Root view. Everything the user sees day to day is YouTube's own mobile UI inside
/// the web view; Onlyu's only additions are the compact queue pill (shown when the native
/// queue has items) and its bottom sheet, plus the hidden diagnostics sheet opened with a
/// three-finger double tap (docs/SETUP.md).
struct ContentView: View {
    @StateObject private var model = BrowserModel()

    var body: some View {
        VStack(spacing: 0) {
            ZStack(alignment: .bottom) {
                WebViewContainer(browser: model.browser)
                QueuePillView(queue: model.queue, isPresented: model.isQueuePresented) {
                    model.isQueuePresented = true
                }
            }
            OnlyuTabBar(activeTab: model.activeTab, avatarURL: model.avatarURL) { tab in
                model.selectTab(tab)
            }
        }
        // Respect the top safe area so videos and YouTube's own header start below the status
        // bar / Dynamic Island. BrowserController extends only the browse web view up behind
        // the status bar, for the blur while scrolling (BrowseTopView). Horizontal edges
        // stay edge-to-edge; the native bottom tab bar occupies the bottom safe area region
        // and paints its background down behind the home indicator (docs/ARCHITECTURE.md §3).
        .ignoresSafeArea(.container, edges: [.horizontal])
        // YouTube's dark page color (#0F0F0F) behind the status bar, so it meets the header
        // without a seam where the browse web view doesn't reach (before iOS 26).
        .background(Color(red: 15 / 255, green: 15 / 255, blue: 15 / 255).ignoresSafeArea())
        .preferredColorScheme(.dark)
        .sheet(isPresented: $model.isQueuePresented) {
            QueuePanelView(
                queue: model.queue,
                onSelect: { item in model.selectQueueItem(item) },
                onPlay: { item in model.playQueueItem(item) },
                onClear: { model.clearQueue() }
            )
            .preferredColorScheme(.dark)
        }
        .sheet(isPresented: $model.isDiagnosticsPresented) {
            DiagnosticsView(
                store: model.diagnostics,
                onReload: { model.reload() },
                onNativeVideoSpike: { mode, videoId in
                    model.runNativeVideoSpike(mode: mode, videoId: videoId)
                },
                onNativeVideoSpikeStop: { model.stopNativeVideoSpike() },
                currentVideoId: { model.nativeVideoSpikeVideoId() }
            )
            .preferredColorScheme(.dark)
        }
    }
}
