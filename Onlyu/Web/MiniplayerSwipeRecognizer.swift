import UIKit
import WebKit

/// Swipe-down-to-miniplayer gesture for the web view.
///
/// The visual half lives in the page (`miniplayer.js`: the watch player is pinned bottom-right
/// and YouTube's body-level player container is restyled as a card). This class only decides
/// when a swipe happened and talks to that module.
///
/// A one-finger `UIPanGestureRecognizer` on the web view's scroll view does the judging. It is
/// deliberately lenient about direction (a swipe from the left edge of the phone naturally drifts
/// to the right — a 14 pt horizontal limit made left-side swipes impossible) and strict about
/// *where* the swipe starts (on the video, not over the comments/description), so page scrolling
/// is never hijacked:
///
///  - `shouldBegin` accepts any downward, non-horizontal drag; `canStartAt` then decides whether
///    the touch started on the playing video;
///  - `.began` asks the page `canStartAt` in **viewport** coordinates and logs the refusal reason;
///  - `.changed` freezes the page scroll at 16 pt (`prepare`) and commits the card at 48 pt
///    (`commit`) with a light haptic;
///  - `.ended`/`.cancelled` restores the scroll if the gesture was abandoned after `prepare`.
///
/// `cancelsTouchesInView` and the delays are off and recognition is simultaneous with WebKit's
/// gestures, so scrolling, double-tap seek and carousels keep working. (An earlier version used a
/// "tracking" pan whose delegate returned false from `shouldBegin` to observe touches without
/// competing; that recognizer never received the rest of the touch sequence, which is why the
/// swipe silently did nothing.)
@MainActor
final class MiniplayerGestureCoordinator: NSObject {
    /// Downward travel (points) that turns the in-flight swipe into a miniplayer.
    static let activationDistance: CGFloat = 48
    /// Travel (points) after which the page freezes its scroll offset.
    static let prepareDistance: CGFloat = 16
    /// Minimum horizontal allowance (points); beyond it the swipe is rejected once it is also
    /// wider than `slope * dy` (a left-thumb swipe angles right).
    static let minHorizontalTolerance: CGFloat = 24
    /// Horizontal drift allowed per point of downward travel.
    static let horizontalSlope: CGFloat = 0.8
    /// Swipes starting in the bottom band (the floating tab bar) are left to the page.
    static let bottomExclusion: CGFloat = 80

    private weak var webView: WKWebView?
    private let diagnostics: DiagnosticsStore
    private var startedOnShorts = false

    private lazy var swipePan: UIPanGestureRecognizer = {
        let pan = UIPanGestureRecognizer(target: self, action: #selector(handleSwipePan(_:)))
        pan.cancelsTouchesInView = false
        pan.delaysTouchesBegan = false
        pan.delaysTouchesEnded = false
        pan.maximumNumberOfTouches = 1
        pan.delegate = self
        return pan
    }()

    private var startPoint: CGPoint?
    private var tracked = false
    private var prepared = false
    private var committed = false
    private var ignoring = false
    private var logThrottle: TimeInterval = 0

    init(webView: WKWebView, diagnostics: DiagnosticsStore) {
        self.webView = webView
        self.diagnostics = diagnostics
        super.init()
    }

    /// Adds the recognizer to the scroll view that hosts the web content (the same view
    /// WebKit's own content pan lives on). No private KVC anywhere: `_touchDelegateRole` is
    /// private and a wrong key aborts the app at launch.
    func install(on webView: WKWebView) {
        self.webView = webView
        webView.scrollView.addGestureRecognizer(swipePan)
    }

    // MARK: Gesture handling

    @objc private func handleSwipePan(_ pan: UIPanGestureRecognizer) {
        guard let view = pan.view else { return }
        let location = pan.location(in: view)

        switch pan.state {
        case .began:
            begin(pan, view: view, location: location)
        case .changed:
            changed(pan, view: view, location: location)
        case .ended:
            if tracked, !committed {
                let saved = startPoint ?? location
                log("debug", "miniplayer: pan ended short (dx=\(Int(location.x - saved.x)), dy=\(Int(location.y - saved.y)))")
            }
            finish()
        case .cancelled, .failed:
            if prepared, !committed {
                log("debug", "miniplayer: swipe cancelled before commit; scroll restored")
            } else if tracked {
                log("debug", "miniplayer: pan cancelled by another gesture")
            }
            finish()
        default:
            break
        }
    }

    private func begin(_ pan: UIPanGestureRecognizer, view: UIView, location: CGPoint) {
        startedOnShorts = currentPageIsShorts
        let translation = pan.translation(in: view)
        let start = CGPoint(x: location.x - translation.x, y: location.y - translation.y)
        startPoint = start
        tracked = false
        prepared = false
        committed = false
        ignoring = false

        if start.y > view.bounds.height - Self.bottomExclusion {
            ignoring = true
            log("debug", "miniplayer: ignored, swipe started on the tab bar (y=\(Int(start.y)))")
            return
        }
        if startedOnShorts {
            ignoring = true
            log("debug", "miniplayer: ignored on the Shorts feed")
            return
        }

        guard let answer = evaluateJSON(canStartScript(point: start)) as? [String: Any] else {
            ignoring = true
            log("warn", "miniplayer: canStartAt returned nothing (module missing or JS error)")
            return
        }
        if answer["ok"] as? Bool == true {
            tracked = true
            log("debug", "miniplayer: pan began (x=\(Int(start.x)), y=\(Int(start.y)), onVideo=true)")
        } else {
            ignoring = true
            let reason = answer["reason"] as? String ?? "unknown"
            log("debug", "miniplayer: canStartAt failed (\(reason)) at (x=\(Int(start.x)), y=\(Int(start.y)))")
        }
    }

    private func changed(_ pan: UIPanGestureRecognizer, view: UIView, location: CGPoint) {
        guard tracked, !ignoring, !committed, let start = startPoint else { return }
        let dx = location.x - start.x
        let dy = location.y - start.y
        let maxDrift = max(Self.minHorizontalTolerance, dy * Self.horizontalSlope)
        if dy <= 0 || abs(dx) > maxDrift {
            tracked = false
            if prepared { cancelPrepare() }
            log("debug", "miniplayer: ignored, swipe left vertical (dx=\(Int(dx)), dy=\(Int(dy)))")
            return
        }

        if !prepared, dy >= Self.prepareDistance {
            let answer = evaluateJSON(prepareScript(point: start)) as? [String: Any]
            guard let answer, answer["ok"] as? Bool == true else {
                tracked = false
                let reason = (answer?["reason"] as? String) ?? "unknown"
                log("warn", "miniplayer: prepare failed (\(reason))")
                return
            }
            prepared = true
            log("debug", "miniplayer: scroll frozen at \(answer["scrollY"] ?? "?")")
        }

        if prepared, dy >= Self.activationDistance {
            committed = true
            tracked = false
            let answer = evaluateJSON(commitScript()) as? [String: Any]
            if (answer?["ok"] as? Bool) == true {
                log("info", "swipe down → miniplayer (x=\(Int(start.x)), y=\(Int(start.y)), dx=\(Int(dx)), dist=\(Int(dy)))")
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            } else {
                let reason = (answer?["reason"] as? String) ?? "unknown"
                log("warn", "swipe down did not start the miniplayer (\(reason)); scrolling restored")
                webView?.evaluateJavaScript("window.__onlyuMini && window.__onlyuMini.cancel && window.__onlyuMini.cancel()") { _, _ in }
            }
            startPoint = nil
        }
    }

    private func finish() {
        // A prepared-but-not-committed gesture must scroll back to where it started.
        if prepared, !committed { cancelPrepare() }
        startPoint = nil
        tracked = false
        prepared = false
        committed = false
        ignoring = false
    }

    // MARK: Page calls

    /// Runs page JavaScript from the gesture path. The documented API is asynchronous, so this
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

    // Coordinates are in the scroll view's *content* space; the page compares them with
    // `getBoundingClientRect()` (viewport space). Passing content space made `onVideo` wrong for
    // every touch once the page was scrolled, so subtract the scroll offset here.
    private func viewportPoint(_ point: CGPoint) -> CGPoint {
        let offset = webView?.scrollView.contentOffset ?? .zero
        return CGPoint(x: point.x - offset.x, y: point.y - offset.y)
    }

    private func canStartScript(point: CGPoint) -> String {
        let p = viewportPoint(point)
        return "(function(){try{var m=window.__onlyuMini;if(!m||!m.canStartAt){return {ok:false,reason:'module-missing'};}return m.canStartAt(\(p.x),\(p.y));}catch(e){return {ok:false,reason:'js-error'};}})()"
    }

    private func prepareScript(point: CGPoint) -> String {
        let p = viewportPoint(point)
        return "(function(){try{var m=window.__onlyuMini;if(!m||!m.prepare){return {ok:false,reason:'module-missing'};}return m.prepare(\(p.x),\(p.y));}catch(e){return {ok:false,reason:'js-error'};}})()"
    }

    private func commitScript() -> String {
        "(function(){try{var m=window.__onlyuMini;if(!m||!m.commit){return {ok:false,reason:'module-missing'};}return m.commit();}catch(e){return {ok:false,reason:'js-error'};}})()"
    }

    private func cancelPrepare() {
        prepared = false
        webView?.evaluateJavaScript("window.__onlyuMini && window.__onlyuMini.cancel && window.__onlyuMini.cancel()") { _, _ in }
    }

    // MARK: Page state hints

    private var currentPageIsShorts: Bool {
        guard let url = webView?.url?.absoluteString else { return false }
        return url.contains("/shorts/")
    }

    // MARK: Logging

    func log(_ level: String, _ message: String) {
        let now = Date().timeIntervalSince1970
        if level == "debug", now - logThrottle < 0.3 { return }
        logThrottle = now
        diagnostics.appendLog(script: "miniplayer", level: level, message: message)
    }
}

// MARK: - UIGestureRecognizerDelegate

extension MiniplayerGestureCoordinator: UIGestureRecognizerDelegate {
    /// Accept any downward drag that is not essentially horizontal. `canStartAt` narrows the
    /// decision to touches that land on the playing video. Shorts and the tab bar are refused
    /// here so their scrolls never even pause.
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard gestureRecognizer === swipePan, let view = gestureRecognizer.view else { return true }
        let translation = swipePan.translation(in: view)
        let velocity = swipePan.velocity(in: view)
        let travel = translation.y != 0 ? translation : velocity
        if travel.y <= 0 { return false }
        // Reject horizontal carousels and sheet drawers, but allow a natural diagonal swipe.
        if abs(travel.x) > max(translation.y * 1.2, 18) { return false }
        let startY = swipePan.location(in: view).y - translation.y
        if startY > view.bounds.height - Self.bottomExclusion { return false }
        if currentPageIsShorts { return false }
        return true
    }

    /// Run alongside WebKit's scrolling and YouTube's own handlers instead of fighting them.
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        true
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        false
    }
}
