import SwiftUI

/// Bridges the WKWebView owned by `BrowserController` into SwiftUI.
struct WebViewContainer: UIViewRepresentable {
    func makeCoordinator() -> BrowserController {
        BrowserController()
    }

    func makeUIView(context: Context) -> UIView {
        context.coordinator.webView
    }

    func updateUIView(_ uiView: UIView, context: Context) {}
}
