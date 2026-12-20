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
    /// Set by `BrowserModel`: a player event (`playing`, `paused`, `ended`, `videoChanged`, …)
    /// was reported by `queue-bridge.js`.
    var onPlayerEvent: ((PlayerEvent) -> Void)?
    /// Set by `BrowserModel`: the user tapped "Play next in queue" / "Play last in queue" in
    /// YouTube's three-dot video menu.
    var onQueueAdd: ((QueueCommand) -> Void)?

    private let diagnostics: DiagnosticsStore
    private let backgroundKeeper: BackgroundPlaybackKeeper
    private let miniplayerGesture: MiniplayerGestureCoordinator

    init(diagnostics: DiagnosticsStore) {
        self.diagnostics = diagnostics
        let configuration = WebViewConfigurationBuilder.makeConfiguration(scriptLoader: ScriptLoader())
        let webView = WKWebView(frame: .zero, configuration: configuration)
        self.webView = webView
        // Owns background-task / audio-session handling for background playback (Phase 3).
        backgroundKeeper = BackgroundPlaybackKeeper(webView: webView, diagnostics: diagnostics)
        // Swipe-down-from-the-video miniplayer: the page renders the card, this decides when.
        miniplayerGesture = MiniplayerGestureCoordinator(webView: webView, diagnostics: diagnostics)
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

        // The miniplayer reads touch positions; an inspectable web view (Debug builds only)
        // lets the page be inspected, and its `window.__onlyu*` APIs driven, from Safari's
        // Web Inspector on the phone. `isInspectable` lives on WKWebView, not on the
        // configuration — setting it on the configuration via KVC aborts the app at launch.
        #if DEBUG
        if #available(iOS 16.4, *) {
            webView.isInspectable = true
        }
        #endif

        installHiddenDiagnosticsGesture()
        miniplayerGesture.install(on: webView)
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

        switch bridgeMessage {
        case let .queue(command) where !command.video.videoId.isEmpty:
            onQueueAdd?(command)
        case let .player(event):
            onPlayerEvent?(event)
        default:
            break
        }
    }
}

// MARK: - Queue commands (native → page)

extension BrowserController {
    /// YouTube video ids are 11 characters of `[A-Za-z0-9_-]`; accept a slightly wider range
    /// so future formats do not break, but never interpolate anything else into JS.
    static func isValidVideoId(_ id: String) -> Bool {
        guard (6...20).contains(id.count) else { return false }
        return id.unicodeScalars.allSatisfy { scalar in
            switch scalar {
            case "A"..."Z", "a"..."z", "0"..."9", "_", "-": return true
            default: return false
            }
        }
    }

    private static func jsString(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let array = String(data: data, encoding: .utf8) else { return "\"\"" }
        // JSONSerialization returns `["…"]`; strip the surrounding brackets.
        return String(array.dropFirst().dropLast())
    }

    private func evaluateQueue(_ expression: String, label: String) {
        webView.evaluateJavaScript(expression) { _, error in
            if let error {
                Log.queue.error("\(label, privacy: .public) failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// Starts playing a queue item. Returns false (and does nothing) for an invalid id or
    /// when `queue-bridge.js` is not present in the page.
    @discardableResult
    func playVideo(id: String) -> Bool {
        guard Self.isValidVideoId(id) else {
            Log.queue.error("refused to play invalid video id")
            return false
        }
        diagnostics.appendLog(script: "queue", level: "info", message: "play \(id)")
        evaluateQueue(
            "window.__onlyuQueue && window.__onlyuQueue.playVideoById(\(Self.jsString(id)))",
            label: "playVideo"
        )
        return true
    }

    func pausePlayback() {
        evaluateQueue("window.__onlyuQueue && window.__onlyuQueue.pause()", label: "pause")
    }

    func resumePlayback() {
        evaluateQueue("window.__onlyuQueue && window.__onlyuQueue.play()", label: "play")
    }

    func seekPlayback(to seconds: Double) {
        guard seconds.isFinite, seconds >= 0 else { return }
        evaluateQueue("window.__onlyuQueue && window.__onlyuQueue.seekTo(\(seconds))", label: "seek")
    }

    func setPlaybackRate(_ rate: Double) {
        guard rate.isFinite, (0.25...4).contains(rate) else { return }
        evaluateQueue("window.__onlyuQueue && window.__onlyuQueue.setRate(\(rate))", label: "setRate")
    }
}

// MARK: - Miniplayer (native → page)

extension BrowserController {
    /// Starts the in-page miniplayer without a gesture (diagnostics, shortcuts, tests).
    func enterMiniplayer() {
        diagnostics.appendLog(script: "miniplayer", level: "info", message: "enter from native")
        webView.evaluateJavaScript("window.__onlyuMini && window.__onlyuMini.enter()") { _, error in
            if let error {
                Log.pip.error("enterMiniplayer failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// Leaves the miniplayer and returns to the watch page.
    func exitMiniplayer() {
        diagnostics.appendLog(script: "miniplayer", level: "info", message: "exit from native")
        webView.evaluateJavaScript("window.__onlyuMini && window.__onlyuMini.exit({focus:true})") { _, _ in }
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
