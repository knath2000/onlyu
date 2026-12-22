import UIKit
import WebKit

/// Root view hosting the browse web view (always on home) and, above it, the watch web view
/// (full-screen or resized to the miniplayer card). Layout is driven by `BrowserController`.
final class BrowserRootView: UIView {
    var onLayout: (() -> Void)?
    override func layoutSubviews() {
        super.layoutSubviews()
        onLayout?()
    }
}

/// Owns the two Stage 2 web views and routes navigation/playback between them:
///  - `webView` (browse): stays on m.youtube.com browsing pages. Taps on /watch links are
///    intercepted by watch-router.js and reported as `openWatch`, so browse is never navigated.
///  - `watchWebView`: created on demand for a video, loaded directly with /watch?v=<id>. It is
///    presented full-screen over browse, or resized by Swift to the miniplayer card frame.
///    Expanding/collapsing never navigates the watch page, so its player is never destroyed.
@MainActor
final class BrowserController: NSObject {
    static let startURL = URL(string: "https://m.youtube.com/")!
    private static let allowedSchemes: Set<String> = ["http", "https", "about", "blob", "data"]

    let rootView = BrowserRootView()
    /// Browse web view (home/search/channel...). Kept for compatibility with BrowserModel.
    let webView: WKWebView
    private(set) var watchWebView: WKWebView?

    enum WatchPresentation { case hidden, fullscreen, miniplayer }
    private(set) var watchPresentation: WatchPresentation = .hidden
    private var currentWatchVideoId: String?
    private var ruleList: WKContentRuleList?

    /// Set by `BrowserModel`: presents the hidden diagnostics sheet.
    var onHiddenDiagnosticsGesture: (() -> Void)?
    /// Set by `BrowserModel`: a player event (`playing`, `paused`, `ended`, `videoChanged`, …)
    /// was reported by `queue-bridge.js`.
    var onPlayerEvent: ((PlayerEvent) -> Void)?
    /// Set by `BrowserModel`: the user tapped "Play next in queue" / "Play last in queue".
    var onQueueAdd: ((QueueCommand) -> Void)?
    /// Set by `BrowserModel`: selected tab + avatar URL changed in the browse view.
    var onTabState: ((String?, String?) -> Void)?

    private let diagnostics: DiagnosticsStore
    private let scriptLoader = ScriptLoader()
    private var backgroundKeeper: BackgroundPlaybackKeeper!
    private var nativeAudioHandoff: NativeAudioHandoff!
    private var nativeVideoSpike: NativeVideoSpike!

    init(diagnostics: DiagnosticsStore) {
        self.diagnostics = diagnostics
        let configuration = WebViewConfigurationBuilder.makeConfiguration(scriptLoader: scriptLoader, role: "browse")
        let webView = WKWebView(frame: .zero, configuration: configuration)
        self.webView = webView
        super.init()

        // Background playback targets whichever web view currently owns the player.
        nativeAudioHandoff = NativeAudioHandoff(
            webViewProvider: { [weak self] in self?.activePlaybackWebView },
            diagnostics: diagnostics
        )
        backgroundKeeper = BackgroundPlaybackKeeper(
            webViewProvider: { [weak self] in self?.activePlaybackWebView },
            diagnostics: diagnostics,
            nativeHandoff: nativeAudioHandoff
        )
        nativeVideoSpike = NativeVideoSpike(
            webViewProvider: { [weak self] in self?.watchWebView },
            diagnostics: diagnostics
        )
        nativeVideoSpike.onOverlayChange = { [weak self] active in
            self?.nativeVideoOverlayChanged(active)
        }

        let controller = configuration.userContentController
        controller.add(WeakScriptMessageHandler(self), name: WebViewConfigurationBuilder.bridgeName)
        configure(webView, role: "browse")

        rootView.backgroundColor = .black
        webView.frame = rootView.bounds
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        rootView.addSubview(webView)
        rootView.onLayout = { [weak self] in self?.layoutWebViews() }

        installHiddenDiagnosticsGesture()
        loadStartPage()
    }

    /// The web view that currently owns playback: the watch web view when it exists.
    var activePlaybackWebView: WKWebView {
        watchWebView ?? webView
    }

    private func configure(_ wv: WKWebView, role: String) {
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = (role == "browse")
        wv.isOpaque = false
        wv.backgroundColor = .black
        wv.scrollView.backgroundColor = .black
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.overrideUserInterfaceStyle = .dark
        #if DEBUG
        if #available(iOS 16.4, *) { wv.isInspectable = true }
        #endif
    }

    /// Compiles/loads the ad-blocking rule list first, then loads YouTube's mobile web client.
    private func loadStartPage() {
        ContentRuleStore.load { [weak self] ruleList, ruleCount in
            Task { @MainActor in
                guard let self else { return }
                if let ruleList {
                    self.ruleList = ruleList
                    self.webView.configuration.userContentController.add(ruleList)
                    self.diagnostics.setContentRules(.active(ruleCount: ruleCount))
                } else {
                    self.diagnostics.setContentRules(.failed)
                }
                self.webView.load(URLRequest(url: Self.startURL))
            }
        }
    }

    // MARK: Watch web view lifecycle

    static func videoId(from url: URL) -> String? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let value = components.queryItems?.first(where: { $0.name == "v" })?.value,
              isValidVideoId(value) else { return nil }
        return value
    }

    private func ensureWatchWebView() -> WKWebView {
        if let existing = watchWebView { return existing }
        let configuration = WebViewConfigurationBuilder.makeConfiguration(scriptLoader: scriptLoader, role: "watch")
        configuration.userContentController.add(WeakScriptMessageHandler(self), name: WebViewConfigurationBuilder.bridgeName)
        if let ruleList { configuration.userContentController.add(ruleList) }
        let wv = WKWebView(frame: rootView.bounds, configuration: configuration)
        configure(wv, role: "watch")
        // Opaque black card surface: nothing from the browse web view must show through.
        wv.isOpaque = true
        wv.backgroundColor = .black
        wv.scrollView.isOpaque = true
        wv.scrollView.backgroundColor = .black
        wv.layer.masksToBounds = true
        wv.layer.cornerRadius = 0
        wv.layer.cornerCurve = .continuous
        watchWebView = wv
        rootView.addSubview(wv)
        attachWatchGestures(wv)
        return wv
    }

    private func attachWatchGestures(_ wv: WKWebView) {
        let edge = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(handleWatchEdgePan(_:)))
        edge.edges = .left
        edge.cancelsTouchesInView = false
        edge.delegate = self
        wv.addGestureRecognizer(edge)
    }

    @objc private func handleWatchEdgePan(_ recognizer: UIScreenEdgePanGestureRecognizer) {
        guard recognizer.state == .ended else { return }
        let translation = recognizer.translation(in: rootView)
        guard translation.x > 40, watchPresentation == .fullscreen else { return }
        dismissWatch(source: "edge-back")
    }

    /// Opens a video in the watch web view (created on demand) and presents it full-screen over
    /// the untouched browse web view. If the same video is already minimized, expands instead.
    func openWatch(videoId: String, href: String? = nil, source: String = "browse") {
        guard Self.isValidVideoId(videoId) else { return }
        nativeVideoSpike?.stop(restoreWeb: false, log: "open-watch")
        if currentWatchVideoId == videoId, watchPresentation == .miniplayer {
            expandWatch(source: "reopen-\(source)")
            return
        }
        let url: URL
        if let href, href.hasPrefix("/watch"),
           let built = URL(string: href, relativeTo: URL(string: "https://m.youtube.com"))?.absoluteURL {
            url = built
        } else {
            url = URL(string: "https://m.youtube.com/watch?v=\(videoId)")!
        }
        let wv = ensureWatchWebView()
        currentWatchVideoId = videoId
        diagnostics.appendLog(script: "watch", level: "info", message: "open \(videoId) (\(source))")
        // Home previews must not keep playing under the watch view: stop them BEFORE the watch
        // page starts loading, including videos inside shadow roots / preview custom elements,
        // and re-check briefly in case YouTube resumes or re-creates a preview.
        stopBrowsePlayback(reason: "pre-watch")
        stopBrowsePlayback(reason: "pre-watch+400ms", delay: 0.4)
        stopBrowsePlayback(reason: "pre-watch+1200ms", delay: 1.2)
        wv.load(URLRequest(url: url))
        presentWatchFullscreen(animated: watchPresentation != .hidden)
    }

    private static let stopBrowsePlaybackJS = """
    (function(){
      try {
        var videos = [];
        var roots = [document];
        var shadowRoots = 0;
        var seen = 0;
        while (roots.length && seen < 6000) {
          var root = roots.shift();
          var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (var i = 0; i < all.length && seen < 6000; i++) {
            seen++;
            var el = all[i];
            if (el.tagName === 'VIDEO') { videos.push(el); }
            if (el.shadowRoot) { shadowRoots++; roots.push(el.shadowRoot); }
          }
        }
        var previews = document.querySelectorAll(
          'ytm-video-preview, ytd-video-preview, ytm-shorts-player, #shorts-player, ' +
          '#video-preview-container, #video-preview-portal'
        );
        var playingBefore = 0;
        for (var b = 0; b < videos.length; b++) {
          try { if (!videos[b].paused && !videos[b].ended) { playingBefore++; } } catch (e) {}
        }
        for (var p = 0; p < previews.length; p++) {
          try { if (typeof previews[p].pause === 'function') { previews[p].pause(); } } catch (e) {}
          try { if (typeof previews[p].stop === 'function') { previews[p].stop(); } } catch (e) {}
        }
        for (var k = 0; k < videos.length; k++) {
          try {
            videos[k].pause();
            videos[k].muted = true;
          } catch (e) {}
        }
        // Release the preview media (src/blob/MSE) so the browse WebContent process does not
        // keep holding a media/audio session while the watch WebView goes audible.
        for (var r = 0; r < videos.length; r++) {
          try {
            var sources = videos[r].querySelectorAll ? videos[r].querySelectorAll('source') : [];
            for (var s = 0; s < sources.length; s++) { sources[s].remove(); }
            videos[r].removeAttribute('src');
            if (typeof videos[r].load === 'function') { videos[r].load(); }
          } catch (e) {}
        }
        var main = document.querySelector('#movie_player');
        try { if (main && typeof main.pauseVideo === 'function') { main.pauseVideo(); } } catch (e) {}
        var playingAfter = 0;
        var detail = [];
        for (var m = 0; m < videos.length; m++) {
          try {
            if (!videos[m].paused && !videos[m].ended) { playingAfter++; }
            if (m < 4) {
              detail.push((videos[m].paused ? 'p' : 'P') + (videos[m].ended ? 'e' : '-') +
                ':' + Math.round(Number(videos[m].currentTime) || 0) +
                ':src=' + (videos[m].hasAttribute('src') ? '1' : '0') +
                ':cs=' + String(videos[m].currentSrc || '').slice(-16) +
                ':rs=' + String(videos[m].readyState));
            }
          } catch (e) {}
        }
        return 'videos=' + videos.length + ' playingBefore=' + playingBefore +
          ' playingAfter=' + playingAfter + ' previews=' + previews.length +
          ' shadowRoots=' + shadowRoots + ' main=' + (main ? 1 : 0) +
          ' [' + detail.join(' | ') + ']';
      } catch (e) { return 'error ' + e; }
    })()
    """

    /// Runs `stopBrowsePlaybackJS` in the browse web view and logs what it found/stopped.
    private func stopBrowsePlayback(reason: String, delay: Double = 0) {
        Task { [weak self] in
            if delay > 0 {
                try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            }
            guard let self else { return }
            do {
                let result = try await self.webView.evaluateJavaScript(Self.stopBrowsePlaybackJS)
                let summary = String(describing: result ?? "-")
                self.diagnostics.appendLog(
                    script: "watch",
                    level: "debug",
                    message: "preview stop (\(reason)): \(String(summary.prefix(360)))"
                )
            } catch {
                self.diagnostics.appendLog(
                    script: "watch",
                    level: "warn",
                    message: "preview stop (\(reason)) failed: \(error.localizedDescription)"
                )
            }
        }
    }

    private func presentWatchFullscreen(animated: Bool) {
        guard let wv = watchWebView else { return }
        watchPresentation = .fullscreen
        rootView.bringSubviewToFront(wv)
        let apply = {
            wv.frame = self.rootView.bounds
            wv.layer.cornerRadius = 0
        }
        if animated {
            UIView.animate(withDuration: 0.24, delay: 0, options: [.curveEaseInOut, .allowUserInteraction], animations: apply)
        } else {
            apply()
        }
    }

    /// Rounded 16:9 card corners matching the YouTube app miniplayer.
    static let miniplayerCornerRadius: CGFloat = 18

    /// Frame of the miniplayer card in root-view coordinates (bottom-right, just above the
    /// native tab bar — the root view itself already sits above the bar).
    func miniplayerCardFrame() -> CGRect {
        let bounds = rootView.bounds
        let insets = rootView.safeAreaInsets
        let landscape = bounds.width > bounds.height
        let width = landscape ? min(bounds.width * 0.34, 280) : min(bounds.width * 0.58, 300)
        let height = width * 9 / 16
        let right = max(12, insets.right)
        let bottom = 12 + max(0, insets.bottom)
        return CGRect(x: bounds.width - right - width, y: bounds.height - bottom - height, width: width, height: height)
    }

    /// Miniplayer activated (chevron in the watch web view): shrink the watch web view to the
    /// card frame over the untouched browse web view. No navigation → playback is untouched.
    func collapseWatchToMiniplayer() {
        guard let wv = watchWebView, watchPresentation != .miniplayer else { return }
        watchPresentation = .miniplayer
        rootView.bringSubviewToFront(wv)
        let target = miniplayerCardFrame()
        UIView.animate(
            withDuration: 0.24,
            delay: 0,
            options: [.curveEaseInOut, .allowUserInteraction],
            animations: {
                wv.frame = target
                wv.layer.cornerRadius = Self.miniplayerCornerRadius
            }
        )
        diagnostics.appendLog(script: "watch", level: "info", message: "miniplayer card frame \(Int(target.width))x\(Int(target.height))")
    }

    /// Tapping the card: grow the same watch web view (still on its watch page) back to full screen.
    func expandWatch(source: String = "native") {
        guard let wv = watchWebView, watchPresentation != .fullscreen else { return }
        watchPresentation = .fullscreen
        rootView.bringSubviewToFront(wv)
        // Ensure the page leaves card mode if native initiated the expand.
        wv.evaluateJavaScript("(function(){try{if(window.__onlyuMini&&window.__onlyuMini.exit)window.__onlyuMini.exit({focus:true,action:'expand'});}catch(e){}})()", completionHandler: nil)
        UIView.animate(
            withDuration: 0.24,
            delay: 0,
            options: [.curveEaseInOut, .allowUserInteraction],
            animations: {
                wv.frame = self.rootView.bounds
                wv.layer.cornerRadius = 0
            }
        )
        diagnostics.appendLog(script: "watch", level: "info", message: "expanded watch view (\(source))")
    }

    // MARK: Native bottom tab bar

    static let validTabs: Set<String> = ["home", "shorts", "subscriptions", "you"]

    /// Switches destination from the native bottom bar (or the watch view's home logo).
    /// While a video is full-screen, first shrink it into the miniplayer card so playback
    /// continues, then switch the untouched browse view to the chosen tab.
    func selectTab(_ rawTab: String) {
        var tab = rawTab.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if tab == "subs" { tab = "subscriptions" }
        guard Self.validTabs.contains(tab) else { return }
        diagnostics.appendLog(script: "tabs", level: "info", message: "select \(tab)")
        if watchWebView != nil, watchPresentation == .fullscreen {
            enterMiniplayer()
            // If the watch page cannot enter the card (loading/ended/no player), do not leave
            // a full-screen watch view covering the newly selected tab: dismiss it shortly.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { [weak self] in
                guard let self else { return }
                if self.watchPresentation == .fullscreen {
                    self.dismissWatch(source: "tab-\(tab)")
                }
            }
        }
        selectBrowseTab(tab)
    }

    private func selectBrowseTab(_ tab: String) {
        let js = "(function(){try{return !!(window.__onlyuTabs && window.__onlyuTabs.select(\(Self.jsString(tab))))}catch(e){return false}})()"
        webView.evaluateJavaScript(js) { [weak self] result, error in
            guard let self else { return }
            if let error {
                self.diagnostics.appendLog(script: "tabs", level: "warn", message: "select \(tab) failed: \(error.localizedDescription)")
            } else if (result as? Bool) != true {
                self.diagnostics.appendLog(script: "tabs", level: "warn", message: "select \(tab): tab-bar.js unavailable or pivot item missing")
            }
        }
    }

    /// Dismisses the watch web view and reveals the untouched browse web view underneath.
    func dismissWatch(source: String) {
        guard let wv = watchWebView else { return }
        nativeVideoSpike?.stop(restoreWeb: false, log: "watch-closed")
        watchPresentation = .hidden
        nativeAudioHandoff?.stop()
        wv.evaluateJavaScript("(function(){try{var p=document.getElementById('movie_player'); if(p&&p.pauseVideo)p.pauseVideo(); var v=document.querySelector('video'); if(v)v.pause();}catch(e){}})()", completionHandler: nil)
        wv.removeFromSuperview()
        watchWebView = nil
        currentWatchVideoId = nil
        diagnostics.appendLog(script: "watch", level: "info", message: "dismissed (\(source))")
    }

    private func layoutWebViews() {
        webView.frame = rootView.bounds
        guard let wv = watchWebView else { return }
        switch watchPresentation {
        case .fullscreen:
            wv.frame = rootView.bounds
            wv.layer.cornerRadius = 0
        case .miniplayer:
            wv.frame = miniplayerCardFrame()
            wv.layer.cornerRadius = Self.miniplayerCornerRadius
        case .hidden:
            break
        }
        nativeVideoSpike?.refreshOverlayRect()
    }

    // MARK: Phase 0 native AVPlayer video spike (hybrid overlay)

    /// Makes the watch web view transparent over the native player surface while the spike
    /// runs, and restores the opaque black watch view on stop/fallback.
    private func nativeVideoOverlayChanged(_ active: Bool) {
        guard let wv = watchWebView else { return }
        let surface = nativeVideoSpike.surfaceView
        if active {
            if surface.superview !== rootView {
                rootView.insertSubview(surface, belowSubview: wv)
            }
            surface.isHidden = false
            wv.isOpaque = false
            wv.backgroundColor = .clear
            wv.scrollView.isOpaque = false
            wv.scrollView.backgroundColor = .clear
            wv.layer.backgroundColor = UIColor.clear.cgColor
            diagnostics.appendLog(script: "native-video", level: "info", message: "overlay mount: watch view transparent, surface below watch view")
        } else {
            surface.isHidden = true
            surface.removeFromSuperview()
            wv.isOpaque = true
            wv.backgroundColor = .black
            wv.scrollView.isOpaque = true
            wv.scrollView.backgroundColor = .black
            wv.layer.backgroundColor = UIColor.black.cgColor
            diagnostics.appendLog(script: "native-video", level: "info", message: "overlay unmount: watch view restored opaque")
        }
    }

    private func handleNativeVideoMessage(_ message: NativeVideoMessage) {
        if message.action == "urlProbe" {
            let url = message.url.flatMap { URL(string: $0) }
            let keys = Self.queryKeys(url)
            let host = url?.host ?? "-"
            let http = message.http ?? 0
            let ok = message.ok == true
            diagnostics.appendLog(
                script: "native-video",
                level: ok ? "info" : "warn",
                message: "page fetch probe result id=\(message.probeId ?? "-") ok=\(ok ? 1 : 0) http=\(http) " +
                    "status=\(message.statusText?.isEmpty == false ? message.statusText! : "-") " +
                    "host=\(host) keys=[\(keys)] bytes=\(message.bytes ?? 0) " +
                    "contentType=\(String((message.contentType ?? "-").prefix(36))) " +
                    "contentRange=\(String((message.contentRange ?? "-").prefix(36)))" +
                    ((message.error?.isEmpty == false) ? " error=\(message.error!)" : "")
            )
            return
        }
        guard message.action == "rect" else { return }
        guard let wv = watchWebView else { return }
        let viewportW = message.viewportWidth ?? Double(wv.bounds.width)
        let viewportH = message.viewportHeight ?? Double(wv.bounds.height)
        let scaleX = viewportW > 1 ? wv.bounds.width / CGFloat(viewportW) : 1
        let scaleY = viewportH > 1 ? wv.bounds.height / CGFloat(viewportH) : 1
        let x = wv.frame.minX + CGFloat(message.x ?? 0) * scaleX
        let y = wv.frame.minY + CGFloat(message.y ?? 0) * scaleY
        let width = CGFloat(message.width ?? 0) * scaleX
        let height = CGFloat(message.height ?? 0) * scaleY
        guard message.found == true, width > 1, height > 1 else {
            diagnostics.appendLog(script: "native-video", level: "warn",
                                  message: "rect not found video=\(message.videoId ?? "-") viewport=\(Int(viewportW))x\(Int(viewportH))")
            return
        }
        let frame = CGRect(x: x, y: y, width: width, height: height)
        nativeVideoSpike.surfaceView.frame = frame
        nativeVideoSpike.surfaceView.isHidden = false
        diagnostics.appendLog(script: "native-video", level: "info",
                              message: "rect video=\(message.videoId ?? "-") css=\(Int(message.width ?? 0))x\(Int(message.height ?? 0)) " +
                                  "at(\(Int(message.x ?? 0)),\(Int(message.y ?? 0))) -> root=\(Int(x)),\(Int(y)),\(Int(width)),\(Int(height)) " +
                                  "viewport=\(Int(viewportW))x\(Int(viewportH)) dpr=\(String(format: "%.1f", message.dpr ?? 1))")
    }

    func nativeVideoSpikeVideoId() -> String {
        currentWatchVideoId ?? ""
    }

    func runNativeVideoSpike(mode: String, videoId: String) {
        guard NativeVideoSpikeFeature.isEnabled else {
            diagnostics.setNativeVideoStatus("dormant (Phase 0 no-go; launch with ONLYU_NATIVE_VIDEO_SPIKE=1)")
            diagnostics.appendLog(script: "native-video", level: "warn",
                                  message: "spike is dormant after Phase 0 no-go (ONLYU_NATIVE_VIDEO_SPIKE=1 enables it)")
            return
        }
        let trim = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let testMode = NativeVideoSpike.TestMode(rawValue: mode) else {
            diagnostics.setNativeVideoStatus("error: unknown mode \(mode)")
            return
        }
        guard let wv = watchWebView else {
            diagnostics.setNativeVideoStatus("error: open a video first")
            diagnostics.appendLog(script: "native-video", level: "warn",
                                  message: "spike refused: no watch page — open a video before running")
            return
        }
        // Local synthetic clip tests do not resolve YouTube streams, so they only need the
        // watch page as an overlay host (no valid video id required).
        if testMode == .localMuxed || testMode == .localComposition {
            let id = trim.isEmpty ? (currentWatchVideoId ?? "local") : trim
            let context = NativeVideoSpike.Context(
                videoId: id, apiKey: "", clientVersion: "", visitorData: "", hl: "", gl: "", userAgent: ""
            )
            nativeVideoSpike.start(mode: testMode, videoId: id, context: context)
            return
        }
        guard Self.isValidVideoId(trim) else {
            diagnostics.setNativeVideoStatus("error: invalid video id")
            diagnostics.appendLog(script: "native-video", level: "warn", message: "spike refused: invalid video id \"\(trim)\"")
            return
        }
        let script = "(function(){try{var n=window.__onlyuNativeVideo;if(!n||!n.context)return '';return JSON.stringify(n.context());}catch(e){return '';}})()"
        wv.evaluateJavaScript(script) { [weak self] result, error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let error {
                    self.diagnostics.setNativeVideoStatus("error: page context failed")
                    self.diagnostics.appendLog(script: "native-video", level: "warn",
                                               message: "spike context failed: \(error.localizedDescription)")
                    return
                }
                let jsonText = result as? String ?? ""
                guard let data = jsonText.data(using: .utf8),
                      let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                    self.diagnostics.setNativeVideoStatus("error: native-video.js not ready")
                    self.diagnostics.appendLog(script: "native-video", level: "warn",
                                               message: "spike refused: window.__onlyuNativeVideo.context() returned empty (page still loading?)")
                    return
                }
                let context = NativeVideoSpike.Context(
                    videoId: dict["videoId"] as? String ?? "",
                    apiKey: dict["apiKey"] as? String ?? "",
                    clientVersion: dict["clientVersion"] as? String ?? "",
                    visitorData: dict["visitorData"] as? String ?? "",
                    hl: dict["hl"] as? String ?? "",
                    gl: dict["gl"] as? String ?? "",
                    userAgent: dict["userAgent"] as? String ?? "",
                    loggedIn: Self.describeJSONScalar(dict["loggedIn"]),
                    sessionIndex: Self.describeJSONScalar(dict["sessionIndex"]),
                    pageContext: dict["pageContext"] as? [String: Any],
                    pageFormats: dict["pageFormats"] as? [String: Any]
                )
                if let pageId = dict["videoId"] as? String, !pageId.isEmpty,
                   !trim.isEmpty, pageId != trim {
                    self.diagnostics.appendLog(script: "native-video", level: "warn",
                                               message: "spike requested video=\(trim) but page video=\(pageId) (overlay will use page rect)")
                }
                self.nativeVideoSpike.start(mode: testMode, videoId: trim, context: context)
            }
        }
    }

    func stopNativeVideoSpike() {
        nativeVideoSpike?.stop(restoreWeb: true, log: "ui-stop")
    }

    private static func queryKeys(_ url: URL?) -> String {
        guard let url,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems, !items.isEmpty else { return "-" }
        return items.map(\.name).sorted().joined(separator: ",")
    }

    private static func describeJSONScalar(_ value: Any?) -> String {
        guard let value else { return "-" }
        if let flag = value as? Bool { return flag ? "true" : "false" }
        if let number = value as? NSNumber { return number.stringValue }
        if let text = value as? String, !text.isEmpty { return text }
        return "-"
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
        rootView.addGestureRecognizer(gesture)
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
        guard Self.allowedSchemes.contains(scheme) else {
            // Never let the page hand off to the YouTube app, Safari, or the App Store.
            Log.web.info("cancelled navigation to scheme \(scheme, privacy: .public)")
            diagnostics.appendLog(script: "web", level: "info", message: "cancelled \(scheme) navigation")
            decisionHandler(.cancel)
            return
        }
        // Watch web view: a browser history back/forward that would leave the watch page
        // (direct-loaded /watch has no useful previous entry) dismisses to browse instead.
        if webView === watchWebView, navigationAction.navigationType == .backForward {
            if let url = navigationAction.request.url, url.path == "/watch" {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
                dismissWatch(source: "watch-history-back")
            }
            return
        }
        // Browse web view must stay on browse: a main-frame /watch navigation (missed tap
        // interception or hard link) is cancelled and routed to the watch web view instead.
        if webView === self.webView,
           navigationAction.targetFrame?.isMainFrame == true,
           url.host?.contains("youtube.com") == true,
           url.path == "/watch",
           let videoId = Self.videoId(from: url) {
            decisionHandler(.cancel)
            openWatch(videoId: videoId, href: "/watch?\(url.query ?? "v=\(videoId)")", source: "browse-navigation")
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        diagnostics.notePageFinished(url: webView.url?.absoluteString)
        if webView === watchWebView, let url = webView.url,
           url.host?.contains("youtube.com") == true, url.path == "/watch",
           let videoId = Self.videoId(from: url) {
            currentWatchVideoId = videoId
        }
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
        // A popup from browse to a video opens in the watch web view instead.
        if webView === self.webView, url.host?.contains("youtube.com") == true, url.path == "/watch",
           let videoId = Self.videoId(from: url) {
            openWatch(videoId: videoId, href: "/watch?\(url.query ?? "v=\(videoId)")", source: "browse-popup")
            return nil
        }
        Log.web.info("popup loaded in same web view: \(url.absoluteString, privacy: .public)")
        diagnostics.appendLog(script: "web", level: "info", message: "popup loaded in same web view")
        webView.load(URLRequest(url: url))
        return nil
    }
}

// MARK: - WKScriptMessageHandler

extension BrowserController: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.name == WebViewConfigurationBuilder.bridgeName else { return }
        let fromWatch = (message.webView === watchWebView)
        guard let bridgeMessage = BridgeMessage(body: message.body) else {
            Log.bridge.error("undecodable bridge payload: \(String(describing: message.body), privacy: .public)")
            return
        }
        diagnostics.record(bridgeMessage)

        switch bridgeMessage {
        case let .openWatch(videoId, href):
            openWatch(videoId: videoId, href: href, source: "browse-tap")
        case .watchExit:
            dismissWatch(source: "watch-back")
        case let .tabState(active, avatarURL):
            if !fromWatch { onTabState?(active, avatarURL) }
        case let .tabSelect(tab):
            selectTab(tab)
        case let .miniplayer(state, action):
            if state == "active" {
                collapseWatchToMiniplayer()
            } else if state == "closed" {
                if action == "expand" {
                    expandWatch(source: "miniplayer-expand")
                } else {
                    dismissWatch(source: "miniplayer-close")
                }
            }
        case let .queue(command) where !command.video.videoId.isEmpty:
            onQueueAdd?(command)
        case let .player(event):
            if fromWatch || watchWebView == nil { onPlayerEvent?(event) }
        case let .nativeAudio(message):
            if fromWatch { nativeAudioHandoff?.handle(message) }
        case let .nativeVideo(message):
            if fromWatch { handleNativeVideoMessage(message) }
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
        activePlaybackWebView.evaluateJavaScript(expression) { _, error in
            if let error {
                Log.queue.error("\(label, privacy: .public) failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// Starts playing a queue item. Returns false (and does nothing) for an invalid id.
    /// With no watch web view yet, the video opens in a freshly created watch web view;
    /// otherwise YouTube's own SPA router plays it inside the watch web view.
    @discardableResult
    func playVideo(id: String) -> Bool {
        guard Self.isValidVideoId(id) else {
            Log.queue.error("refused to play invalid video id")
            return false
        }
        diagnostics.appendLog(script: "queue", level: "info", message: "play \(id)")
        guard let watch = watchWebView else {
            openWatch(videoId: id, source: "queue")
            return true
        }
        let wasMiniplayer = (watchPresentation == .miniplayer)
        if watchPresentation != .fullscreen { expandWatch(source: "queue") }
        if wasMiniplayer {
            // The watch page is still mounted; just navigate it to the new video.
            watch.evaluateJavaScript("window.__onlyuQueue && window.__onlyuQueue.playVideoById(\(Self.jsString(id)))") { _, error in
                if let error {
                    Log.queue.error("playVideo failed: \(error.localizedDescription, privacy: .public)")
                }
            }
        } else {
            evaluateQueue("window.__onlyuQueue && window.__onlyuQueue.playVideoById(\(Self.jsString(id)))", label: "playVideo")
        }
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
    /// Starts the miniplayer from native code (diagnostics, shortcuts, tests).
    /// The user-facing entry point is the chevron button inside the watch web view.
    func enterMiniplayer() {
        diagnostics.appendLog(script: "miniplayer", level: "info", message: "enter from native")
        activePlaybackWebView.evaluateJavaScript("window.__onlyuMini && window.__onlyuMini.enter()") { _, error in
            if let error {
                Log.pip.error("enterMiniplayer failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// Leaves the miniplayer and grows the watch web view back to full screen.
    func exitMiniplayer() {
        diagnostics.appendLog(script: "miniplayer", level: "info", message: "exit from native")
        expandWatch(source: "native-exit")
    }
}

// MARK: - UIGestureRecognizerDelegate

extension BrowserController: UIGestureRecognizerDelegate {
    /// The hidden three-finger double tap and the watch edge-back gesture must not block
    /// YouTube's own taps and scroll gestures.
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        true
    }
}
