import SwiftUI

/// Bridges the root container view owned by `BrowserController` (browse web view + watch web
/// view overlay) into SwiftUI.
struct WebViewContainer: UIViewRepresentable {
    let browser: BrowserController

    func makeUIView(context: Context) -> UIView {
        browser.rootView
    }

    func updateUIView(_ uiView: UIView, context: Context) {}
}
