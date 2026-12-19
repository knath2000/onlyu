import SwiftUI

/// Root view. Everything the user sees day to day is YouTube's own mobile UI inside
/// the web view; Onlyu adds no app chrome of its own. The hidden diagnostics sheet is
/// opened with a three-finger double tap (docs/SETUP.md).
struct ContentView: View {
    @StateObject private var model = BrowserModel()

    var body: some View {
        WebViewContainer(browser: model.browser)
            .background(Color.black)
            .ignoresSafeArea()
            .preferredColorScheme(.dark)
            .sheet(isPresented: $model.isDiagnosticsPresented) {
                DiagnosticsView(store: model.diagnostics) {
                    model.reload()
                }
                .preferredColorScheme(.dark)
            }
    }
}
