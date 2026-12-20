import UIKit
import WebKit

/// Swipe-down-to-miniplayer gesture for the web view.
///
/// The visual half lives in the page (`miniplayer.js`: WebKit's own player is minimized and
/// YouTube's body-level player container is pinned bottom-right). This class only decides
/// when a swipe happened and talks to that module.
///
/// Why not a second `UIPanGestureRecognizer`: its recognition can be held back by the scroll
/// view and, once it begins, it may consume the touches or be cancelled after WebKit has
/// already scrolled, so the player visibly jumps before the card appears. Instead this class
/// rides along with WebKit's two pan recognizers and judges the swipe from their translation:
///
///  - a single-finger, downward, mostly-vertical drag on the watch page is tracked;
///  - at 24 pt the page is asked to `prepare()` (freeze the current scroll offset);
///  - at 90 pt the page is asked to `commit()` (minimize + pin the card) and released, with
///    one short hold so the same finger cannot scroll the freshly frozen page;
///  - a tap, a horizontal drag, an upward drag, a Shorts page or the floating tab bar all pass
///    through untouched.
///
/// `shouldRecognizeSimultaneouslyWith` returns true for both recognizers, which is what keeps
/// the gestures from interfering with each other or with YouTube's own handlers.
@MainActor
final class MiniplayerGestureCoordinator: NSObject {
    /// Downward travel (points) that turns the in-flight swipe into a miniplayer.
    static let activationDistance: CGFloat = 90
    /// Travel (points) after which the page freezes its scroll offset.
    static let prepareDistance: CGFloat = 24
    /// Horizontal drift allowed before the swipe is no longer "vertical".
    static let horizontalTolerance: CGFloat = 10
    /// Swipes starting in the bottom band (the floating tab bar) are left to the page.
    static let bottomExclusion: CGFloat = 80

    private weak var webView: WKWebView?
    private let diagnostics: DiagnosticsStore

    private var toggleScrollViews: [UIScrollView] = []
    private var startPoint: CGPoint?
    private var tracked = false
    private var prepared = false
    private var committed = false
    private var holdUntil: Date?
    private var holdToken = 0
    private var logThrottle: TimeInterval = 0

    init(webView: WKWebView, diagnostics: DiagnosticsStore) {
        self.webView = webView
        self.diagnostics = diagnostics
        super.init()
    }

    /// Attaches to the web view's pan recognizers. Live pan position is not readable when a
    /// recognizer belongs to an internal WebKit view, so the coordinator also installs a
    /// transparent tracking pan on the web view itself; this recognizer never begins
    /// (`gestureRecognizerShouldBegin` is false), it only reports touch travel to the delegate.
    func install(on webView: WKWebView) {
        self.webView = webView
        trackDelegate(of: webView)
        let tracker = TrackingPanGestureRecognizer(target: self, action: nil)
        tracker.delegate = self
        tracker.cancelsTouchesInView = false
        tracker.delaysTouchesBegan = false
        tracker.delaysTouchesEnded = false
        tracker.onTouch = { [weak self] view, point in self?.touchesChanged(view: view, point: point) }
        webView.addGestureRecognizer(tracker)
    }

    // MARK: Touch tracking

    private func touchesChanged(view: UIView, point: CGPoint) {
        if startPoint == nil {
            startPoint = point
            tracked = false
            prepared = false
            committed = false
            let bounds = view.bounds
            if point.y > bounds.height - Self.bottomExclusion { return }
            if isShortsPage { return }
            guard let answer = evaluateJSON(canStartScript(point: point)) as? [String: Any],
                  answer["ok"] as? Bool == true else { return }
            tracked = true
            return
        }

        guard let start = startPoint else { return }
        let dx = point.x - start.x
        let dy = point.y - start.y
        if dy < 0 || abs(dx) > Self.horizontalTolerance {
            tracked = false
            if prepared { cancelPrepare() }
            return
        }
        guard tracked, !committed else { return }

        if !prepared, dy >= Self.prepareDistance, dy > abs(dx) * 1.4 {
            guard let answer = evaluateJSON(prepareScript(point: start)) as? [String: Any],
                  answer["ok"] as? Bool == true else {
                tracked = false
                return
            }
            prepared = true
        }

        if prepared, dy >= Self.activationDistance {
            committed = true
            tracked = false
            beginHold(on: view)
            let answer = evaluateJSON(commitScript())
            if (answer as? [String: Any])?["ok"] as? Bool == true {
                log("info", "swipe down → miniplayer (x=\(Int(start.x)), y=\(Int(start.y)), dist=\(Int(dy)))")
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                startPoint = nil
            } else {
                log("warn", "swipe down did not start the miniplayer")
            }
        }
    }

    /// Called by the tracking recognizer when the last finger lifts.
    func touchesFinished() {
        startPoint = nil
        tracked = false
        prepared = false
    }

    // MARK: Scroll hold after commit

    /// WebKit's own recognizers have had their delegates replaced since iOS 16, and they are
    /// invisible to `webView.gestureRecognizers`. They also answer "no" to simultaneous
    /// recognition by default, which means holding them would also hold the tracker. The hold
    /// therefore wraps the internal pan recognizers' delegate (restoring them on deinit) and
    /// lets everything but a fresh one-finger downward drag through.
    private var trackedRecognizers: [UIPanGestureRecognizer] = []
    private var forwarders: [SimultaneousPanForwarder] = []

    private func trackDelegate(of webView: WKWebView) {
        for recognizer in webView.gestureRecognizers ?? [] {
            guard let pan = recognizer as? UIPanGestureRecognizer,
                  pan is TrackingPanGestureRecognizer == false,
                  trackedRecognizers.contains(pan) == false else { continue }
            trackedRecognizers.append(pan)
            let forwarder = SimultaneousPanForwarder(forwarding: pan.delegate, coordinator: self)
            forwarders.append(forwarder)
            pan.delegate = forwarder
        }
    }

    /// True while the coordinator wants to hold page scrolling (shortly after a commit).
    var blocksDownwardScrolls: Bool { isHolding }

    private func beginHold(on view: UIView) {
        holdToken += 1
        let token = holdToken
        let deadline = Date().addingTimeInterval(0.6)
        holdUntil = deadline
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            guard let self, self.holdToken == token else { return }
            self.holdUntil = nil
        }
    }

    private var isHolding: Bool {
        guard let holdUntil else { return false }
        return Date() < holdUntil
    }

    // MARK: Page calls

    /// Runs page JavaScript from the touch path. The documented API is asynchronous, so this
    /// waits briefly; the page-side handlers are synchronous and cheap (no network, no layout
    /// thrash) so the result comes back in the first runloop turn.
    private func evaluateJSON(_ script: String) -> Any? {
        guard let webView else { return nil }
        var result: Any?
        var finished = false
        webView.evaluateJavaScript(script) { value, error in
            if let error {
                Task { @MainActor in
                    self.log("warn", "miniplayer JS failed: \(error.localizedDescription)")
                }
            }
            result = value
            finished = true
        }
        let until = Date().addingTimeInterval(0.2)
        while !finished, Date() < until {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.002))
        }
        return result
    }

    private func canStartScript(point: CGPoint) -> String {
        "(function(){try{var m=window.__onlyuMini;if(!m||!m.canStartAt){return {ok:false};}return m.canStartAt(\(point.x),\(point.y));}catch(e){return {ok:false};}})()"
    }

    private func prepareScript(point: CGPoint) -> String {
        "(function(){try{var m=window.__onlyuMini;if(!m||!m.prepare){return {ok:false};}return m.prepare(\(point.x),\(point.y));}catch(e){return {ok:false};}})()"
    }

    private func commitScript() -> String {
        "(function(){try{var m=window.__onlyuMini;if(!m||!m.commit){return {ok:false};}return m.commit();}catch(e){return {ok:false};}})()"
    }

    private func cancelPrepare() {
        prepared = false
        webView?.evaluateJavaScript("window.__onlyuMini && window.__onlyuMini.cancel && window.__onlyuMini.cancel()") { _, _ in }
    }

    // MARK: Page state hints

    private var isShortsPage: Bool {
        guard let url = webView?.url?.absoluteString else { return false }
        return url.contains("/shorts/")
    }

    // MARK: Logging

    func log(_ level: String, _ message: String) {
        let now = Date().timeIntervalSince1970
        if level != "info", now - logThrottle < 1.0 { return }
        logThrottle = now
        diagnostics.appendLog(script: "miniplayer", level: level, message: message)
    }
}

// MARK: - Delegate forwarding for WebKit's own recognizers

/// Wraps the delegate WebKit installed on one of its internal pan recognizers so the
/// coordinator can veto non-simultaneous recognition during the short post-commit hold while
/// everything else keeps WebKit's original behaviour.
@MainActor
final class SimultaneousPanForwarder: NSObject, UIGestureRecognizerDelegate {
    private weak var previous: UIGestureRecognizerDelegate?
    private weak var coordinator: MiniplayerGestureCoordinator?

    init(forwarding previous: UIGestureRecognizerDelegate?, coordinator: MiniplayerGestureCoordinator) {
        self.previous = previous
        self.coordinator = coordinator
        super.init()
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        previous?.gestureRecognizerShouldBegin?(gestureRecognizer) ?? true
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        if let coordinator, coordinator.blocksDownwardScrolls,
           let pan = otherGestureRecognizer as? UIPanGestureRecognizer,
           let view = pan.view {
            let translation = pan.translation(in: view)
            if pan.numberOfTouches <= 1, translation.y > 0, abs(translation.x) <= abs(translation.y) {
                return false
            }
        }
        if let answer = previous?.gestureRecognizer?(gestureRecognizer,
                                                     shouldRecognizeSimultaneouslyWith: otherGestureRecognizer) {
            return answer
        }
        return true
    }
}

// MARK: - UIGestureRecognizerDelegate (tracker only)

extension MiniplayerGestureCoordinator: UIGestureRecognizerDelegate {
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        // The tracker never begins: it only exists to report touch travel.
        !(gestureRecognizer is TrackingPanGestureRecognizer)
    }
}

/// A pan recognizer that never begins but reports where the finger is while it is down.
/// `gestureRecognizerShouldBegin` returns false from the coordinator, so it never competes
/// with WebKit's scrolling.
final class TrackingPanGestureRecognizer: UIPanGestureRecognizer {
    var onTouch: ((UIView, CGPoint) -> Void)?

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        report(touches, finished: false)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesMoved(touches, with: event)
        report(touches, finished: false)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        report(touches, finished: true)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        report(touches, finished: true)
    }

    private func report(_ touches: Set<UITouch>, finished: Bool) {
        guard let view, let touch = touches.first else { return }
        let point = touch.location(in: view)
        onTouch?(view, point)
        if finished {
            (delegate as? MiniplayerGestureCoordinator)?.touchesFinished()
        }
    }
}
