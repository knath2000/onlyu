import UIKit
import WebKit

/// Loading Home, at app launch or after a pull: the skeleton cover stays until the feed shows,
/// the load fails or it times out. `BrowserController` passes on the browse web view's
/// navigation events; ones that belong to another load are ignored.
@MainActor
final class HomeLoader: NSObject {
    private final class Load {
        let name: String
        var navigation: WKNavigation?
        init(name: String) { self.name = name }
    }

    private static let timeout: TimeInterval = 10.0
    /// How long a finished page may take to show videos (Home can be empty when signed out).
    private static let feedGrace: TimeInterval = 3.0
    private static let feedPollInterval: TimeInterval = 0.15
    /// True once a video link takes up space on the page.
    private static let feedReadyJS = "(function(){try{var l=document.querySelectorAll('a[href*=\"/watch?\"]');" +
        "for(var i=0;i<l.length;i++){if(l[i].getBoundingClientRect().height>0)return true}}catch(e){}return false})()"

    private let webView: WKWebView
    private let diagnostics: DiagnosticsStore
    private let cover = HomeLoadingCoverView()
    /// Attached to the scroll view only while Home is showing.
    private let refreshControl = UIRefreshControl()
    private var urlObservation: NSKeyValueObservation?
    private var load: Load?

    /// Height of the status bar area the browse web view reaches under.
    var topInset: CGFloat {
        get { cover.topInset }
        set { cover.topInset = newValue }
    }

    init(webView: WKWebView, diagnostics: DiagnosticsStore) {
        self.webView = webView
        self.diagnostics = diagnostics
        super.init()
        // Only the gesture is used; the cover shows the progress.
        refreshControl.tintColor = .clear
        refreshControl.addTarget(self, action: #selector(refresh), for: .valueChanged)
        // KVO on `url` also follows YouTube's in-page navigation.
        urlObservation = webView.observe(\.url, options: [.initial, .new]) { [weak self] _, _ in
            MainActor.assumeIsolated { self?.updateRefreshAvailability() }
        }
    }

    /// Shows the cover before the start page is requested.
    func beginLaunch() {
        begin(Load(name: "launch"), animated: false)
    }

    /// The start page was requested.
    func launched(_ navigation: WKNavigation?) {
        if let load { track(load, navigation: navigation) }
    }

    func didCommit(_ navigation: WKNavigation?) {
        if let load = tracked(navigation) { pollFeed(load) }
    }

    func didFinish(_ navigation: WKNavigation?) {
        if let load = tracked(navigation) { end(load, after: Self.feedGrace, reason: "finished without videos") }
    }

    func didFail(_ navigation: WKNavigation?) {
        if tracked(navigation) != nil { end(reason: "failed") }
    }

    /// Home only. A `#fragment` means a menu is open (`#bottom-sheet`), where a pull must not reload.
    private func updateRefreshAvailability() {
        let url = webView.url
        let onHome = url?.host == "m.youtube.com" && (url?.path == "/" || url?.path == "")
            && url?.fragment == nil
        // There is no URL yet at launch.
        if url != nil, !onHome { end(reason: "left home") }
        let control = onHome ? refreshControl : nil
        guard webView.scrollView.refreshControl !== control else { return }
        webView.scrollView.refreshControl = control
    }

    @objc private func refresh() {
        let load = Load(name: "refresh")
        begin(load, animated: true)
        refreshControl.endRefreshing()
        track(load, navigation: webView.reload())
    }

    /// Shows the loading cover. It sits inside the browse web view, so a video stays above it.
    private func begin(_ load: Load, animated: Bool) {
        self.load = load
        diagnostics.appendLog(script: "web", level: "info", message: "home \(load.name) started")
        cover.layer.removeAllAnimations()
        if cover.superview == nil {
            cover.alpha = 0
            cover.frame = webView.bounds
            cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            webView.addSubview(cover)
        }
        cover.beginLoading()
        UIView.animate(withDuration: animated ? 0.15 : 0) { self.cover.alpha = 1 }
    }

    private func track(_ load: Load, navigation: WKNavigation?) {
        guard self.load === load else { return }
        guard let navigation else {
            end(reason: "no navigation")
            return
        }
        load.navigation = navigation
        end(load, after: Self.timeout, reason: "timeout")
    }

    private func end(_ load: Load, after delay: TimeInterval, reason: String) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self, self.load === load else { return }
            self.end(reason: reason)
        }
    }

    /// Waits for videos to show: the page can finish loading before YouTube draws the feed.
    private func pollFeed(_ load: Load) {
        guard self.load === load else { return }
        webView.evaluateJavaScript(Self.feedReadyJS) { [weak self] result, _ in
            guard let self, self.load === load else { return }
            if (result as? Bool) == true {
                self.end(reason: "feed ready")
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.feedPollInterval) { [weak self] in
                self?.pollFeed(load)
            }
        }
    }

    private func end(reason: String) {
        guard let load else { return }
        self.load = nil
        diagnostics.appendLog(script: "web", level: "info", message: "home \(load.name) ended (\(reason))")
        UIView.animate(withDuration: 0.2, delay: 0, options: .beginFromCurrentState) {
            self.cover.alpha = 0
        } completion: { [weak self] _ in
            // A new load may have started during the fade.
            guard let self, self.load == nil else { return }
            self.cover.endLoading()
            self.cover.removeFromSuperview()
        }
    }

    /// The current load, if `navigation` is its own.
    private func tracked(_ navigation: WKNavigation?) -> Load? {
        guard let load, let pending = load.navigation, navigation === pending else { return nil }
        return load
    }
}
