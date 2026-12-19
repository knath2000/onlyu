import SwiftUI

/// Root view. Everything the user sees day to day is YouTube's own mobile UI inside
/// the web view; Onlyu adds no app chrome of its own. The hidden diagnostics sheet is
/// opened with a three-finger double tap (docs/SETUP.md).
struct ContentView: View {
    @StateObject private var model = BrowserModel()

    var body: some View {
        WebViewContainer(browser: model.browser)
            // Respect the top safe area so YouTube's own header (search, menus, back button)
            // starts below the status bar / Dynamic Island like the native app. Bottom and
            // horizontal edges stay edge-to-edge so the web tab bar and landscape content are
            // not boxed in (docs/ARCHITECTURE.md §3).
            .ignoresSafeArea(.container, edges: [.bottom, .horizontal])
            // Black behind the status bar, matching the forced-dark page (no flash/bright band).
            .background(Color.black.ignoresSafeArea())
            .preferredColorScheme(.dark)
            .sheet(isPresented: $model.isDiagnosticsPresented) {
                DiagnosticsView(store: model.diagnostics) {
                    model.reload()
                }
                .preferredColorScheme(.dark)
            }
    }
}
