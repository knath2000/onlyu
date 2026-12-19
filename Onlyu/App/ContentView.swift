import SwiftUI

/// Root view. Everything the user sees day to day is YouTube's own mobile UI inside
/// the web view; Onlyu adds no app chrome of its own in Phase 0.
struct ContentView: View {
    var body: some View {
        WebViewContainer()
            .background(Color.black)
            .ignoresSafeArea()
            .preferredColorScheme(.dark)
    }
}
