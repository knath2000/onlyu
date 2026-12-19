import UIKit
import WebKit

/// Owns the single WKWebView and acts as its navigation, UI, gesture and script-message
/// delegate.
///
/// Phase 1 scope: load m.youtube.com with the bundled scripts and content rules, keep every
/// navigation and popup in-app, decode typed bridge messages into `DiagnosticsStore`, and
/// expose the hidden diagnostics gesture. Feature logic (adblock handling, background play,
/// PiP, queue) lands in later phases — see docs/PLAN.md.
@MainActor
final class BrowserController: NSObject {
    static let startURL = URL(string: "https://m.youtube.com/")!
    private static let allowedSchemes: Set<String> = ["http", "https", "about", "blob", "data"]

    let webView: WKWebView

    /// Set by `BrowserModel`: presents the hidden diagnostics sheet.
    var onHiddenDiagnosticsGesture: (() -> Void)?

    private let diagnostics: DiagnosticsStore
    private let backgroundKeeper: BackgroundPlaybackKeeper

    init(diagnostics: DiagnosticsStore) {
        self.diagnostics = diagnostics
        let configuration = WebViewConfigurationBuilder.makeConfiguration(scriptLoader: ScriptLoader())
        let webView = WKWebView(frame: .zero, configuration: configuration)
        self.webView = webView
        // Owns background-task / audio-session handling for background playback (Phase 3).
        backgroundKeeper = BackgroundPlaybackKeeper(webView: webView, diagnostics: diagnostics)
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
        // Keep WebKit's native appearance dark so `prefers-color-scheme` matches the forced-dark page
        // and selection/caret colours stay readable (ui-cleanup.js sets <html dark>).
        webView.overrideUserInterfaceStyle = .dark

        installHiddenDiagnosticsGesture()
        loadStartPage()
    }

    /// Compiles/loads the ad-blocking rule list first, then loads YouTube's mobile web client.
    private func loadStartPage() {
        ContentRuleStore.load { [weak self] ruleList, ruleCount in
            Task { @MainActor in
                guard let self else { return }
                if let ruleList {
                    self.webView.configuration.userContentController.add(ruleList)
                    self.diagnostics.setContentRules(.active(ruleCount: ruleCount))
                } else {
                    self.diagnostics.setContentRules(.failed)
                }
                self.webView.load(URLRequest(url: Self.startURL))
            }
        }
    }

    // MARK: Hidden diagnostics gesture (three-finger double tap)

    private func installHiddenDiagnosticsGesture() {
        let gesture = UITapGestureRecognizer(target: self, action: #selector(handleHiddenDiagnosticsGesture(_:)))
        gesture.numberOfTouchesRequired = 3
        gesture.numberOfTapsRequired = 2
        gesture.cancelsTouchesInView = false
        gesture.delaysTouchesBegan = false
        gesture.delaysTouchesEnded = false
        gesture.delegate = self
        webView.addGestureRecognizer(gesture)
    }

    @objc private func handleHiddenDiagnosticsGesture(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended else { return }
        Log.diagnostics.info("hidden diagnostics gesture recognised")
        onHiddenDiagnosticsGesture?()
    }
}

// MARK: - WKNavigationDelegate

extension BrowserController: WKNavigationDelegate {
    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else {
            decisionHandler(.allow)
            return
        }
        if Self.allowedSchemes.contains(scheme) {
            decisionHandler(.allow)
        } else {
            // Never let the page hand off to the YouTube app, Safari, or the App Store.
            Log.web.info("cancelled navigation to scheme \(scheme, privacy: .public)")
            diagnostics.appendLog(script: "web", level: "info", message: "cancelled \(scheme) navigation")
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        diagnostics.notePageFinished(url: webView.url?.absoluteString)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        Log.web.error("navigation failed: \(error.localizedDescription, privacy: .public)")
        diagnostics.appendLog(script: "web", level: "error", message: "navigation failed: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // Cancelled navigations (our own scheme cancellations) are not failures.
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 { return }
        Log.web.error("provisional navigation failed: \(error.localizedDescription, privacy: .public)")
        diagnostics.appendLog(script: "web", level: "error", message: "load failed: \(error.localizedDescription)")
    }
}

// MARK: - WKUIDelegate

extension BrowserController: WKUIDelegate {
    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        // Only popups (`target="_blank"`, `window.open`) with no target frame reach this delegate.
        guard navigationAction.targetFrame == nil, let url = navigationAction.request.url else { return nil }
        let scheme = url.scheme?.lowercased() ?? ""
        guard Self.allowedSchemes.contains(scheme) else {
            Log.web.info("cancelled popup with scheme \(scheme, privacy: .public)")
            return nil
        }
        // Ignore the initial about:blank window some popups open before navigating: loading it in
        // the main web view would replace the current page with a blank one.
        if scheme == "about" { return nil }
        Log.web.info("popup loaded in main web view: \(url.absoluteString, privacy: .public)")
        diagnostics.appendLog(script: "web", level: "info", message: "popup loaded in main web view")
        webView.load(URLRequest(url: url))
        return nil
    }
}

// MARK: - WKScriptMessageHandler

extension BrowserController: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.name == WebViewConfigurationBuilder.bridgeName else { return }
        guard let bridgeMessage = BridgeMessage(body: message.body) else {
            Log.bridge.error("undecodable bridge payload: \(String(describing: message.body), privacy: .public)")
            return
        }
        diagnostics.record(bridgeMessage)
    }
}

// MARK: - UIGestureRecognizerDelegate

extension BrowserController: UIGestureRecognizerDelegate {
    /// The hidden three-finger double tap must not block YouTube's own taps and scroll gestures.
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        true
    }
}
