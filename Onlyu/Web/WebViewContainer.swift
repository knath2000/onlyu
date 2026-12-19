import SwiftUI

/// Bridges the WKWebView owned by `BrowserController` into SwiftUI.
struct WebViewContainer: UIViewRepresentable {
    let browser: BrowserController

    func makeUIView(context: Context) -> UIView {
        browser.webView
    }

    func updateUIView(_ uiView: UIView, context: Context) {}
}
