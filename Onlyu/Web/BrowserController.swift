import UIKit
import WebKit

/// Owns the single WKWebView and acts as its navigation, UI and script-message delegate.
///
/// Phase 0 scope: load m.youtube.com with the bundled scripts and content rules, keep
/// every navigation in-app, and log bridge messages. Feature logic (adblock handling,
/// background play, PiP, queue) lands in later phases — see docs/PLAN.md.
@MainActor
final class BrowserController: NSObject {
    static let startURL = URL(string: "https://m.youtube.com/")!
    private static let allowedSchemes: Set<String> = ["http", "https", "about", "blob", "data"]

    let webView: WKWebView

    override init() {
        let configuration = WebViewConfigurationBuilder.makeConfiguration(scriptLoader: ScriptLoader())
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()

        let controller = configuration.userContentController
        controller.add(WeakScriptMessageHandler(self), name: WebViewConfigurationBuilder.bridgeName)

        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = .black
        webView.scrollView.backgroundColor = .black
        webView.scrollView.contentInsetAdjustmentBehavior = .never

        loadStartPage()
    }

    /// Compiles/loads the ad-blocking rule list first, then loads YouTube's mobile web client.
    private func loadStartPage() {
        ContentRuleStore.load { [weak self] ruleList in
            Task { @MainActor in
                guard let self else { return }
                if let ruleList {
                    self.webView.configuration.userContentController.add(ruleList)
                } else {
                    NSLog("[Onlyu] continuing without content rules")
                }
                self.webView.load(URLRequest(url: Self.startURL))
            }
        }
    }
}

extension BrowserController: WKNavigationDelegate {
    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let scheme = navigationAction.request.url?.scheme?.lowercased() else {
            decisionHandler(.allow)
            return
        }
        if Self.allowedSchemes.contains(scheme) {
            decisionHandler(.allow)
        } else {
            // Never let the page hand off to the YouTube app, Safari, or the App Store.
            decisionHandler(.cancel)
        }
    }
}

extension BrowserController: WKUIDelegate {
    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        // target="_blank" links and window.open (used by Google sign-in) load in the same web view.
        if navigationAction.targetFrame == nil, let url = navigationAction.request.url {
            webView.load(URLRequest(url: url))
        }
        return nil
    }
}

extension BrowserController: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.name == WebViewConfigurationBuilder.bridgeName else { return }
        // Phase 1 replaces this with typed BridgeMessage decoding and diagnostics storage.
        NSLog("[Onlyu] bridge: \(String(describing: message.body))")
    }
}
