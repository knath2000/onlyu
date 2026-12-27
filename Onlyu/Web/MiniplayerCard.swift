import UIKit
import WebKit

/// The watch web view as a small card: its corner, kept across app restarts, and dragging it to
/// another one. `BrowserController` decides when the watch web view is a card.
@MainActor
final class MiniplayerCard: NSObject {
    /// Rounded 16:9 card corners matching the YouTube app miniplayer.
    static let cornerRadius: CGFloat = 18
    private static let cornerKey = "onlyu.miniplayerCorner"

    private let rootView: UIView
    private let diagnostics: DiagnosticsStore
    private weak var webView: WKWebView?
    private var pan: UIPanGestureRecognizer?
    private var corner = UserDefaults.standard.string(forKey: MiniplayerCard.cornerKey)
        .flatMap(MiniplayerCardLayout.Corner.init(rawValue:)) ?? .bottomRight {
        didSet { UserDefaults.standard.set(corner.rawValue, forKey: Self.cornerKey) }
    }
    /// The card and root size when the finger went down. Nil: not being dragged.
    private var drag: (frame: CGRect, rootSize: CGSize)?

    /// Whether the watch web view is a card now. Only then can it be dragged.
    var isActive = false {
        didSet {
            if !isActive { endDrag() }
            pan?.isEnabled = isActive
        }
    }

    init(rootView: UIView, diagnostics: DiagnosticsStore) {
        self.rootView = rootView
        self.diagnostics = diagnostics
    }

    var frame: CGRect {
        let insets = rootView.safeAreaInsets
        return MiniplayerCardLayout.frame(in: rootView.bounds,
                                          insets: (insets.top, insets.left, insets.bottom, insets.right),
                                          corner: corner)
    }

    func attach(to webView: WKWebView, delegate: UIGestureRecognizerDelegate) {
        self.webView = webView
        let pan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = true
        pan.delegate = delegate
        pan.isEnabled = isActive
        webView.addGestureRecognizer(pan)
        // The page must not scroll under a card drag.
        webView.scrollView.panGestureRecognizer.require(toFail: pan)
        self.pan = pan
    }

    func isDragGesture(_ recognizer: UIGestureRecognizer) -> Bool {
        pan != nil && recognizer === pan
    }

    /// Puts the card in its corner after a layout change.
    func layout() {
        if let drag {
            // A drag owns the frame, unless the root size changed (rotation).
            guard drag.rootSize != rootView.bounds.size else { return }
            endDrag()
            pan?.isEnabled = false
            pan?.isEnabled = true
        }
        place()
    }

    /// The card's look, for the caller to animate.
    func place() {
        webView?.frame = frame
        webView?.layer.cornerRadius = Self.cornerRadius
    }

    @objc private func handlePan(_ recognizer: UIPanGestureRecognizer) {
        guard let webView, isActive else { return }
        switch recognizer.state {
        case .began:
            // Grabbed mid-animation: start from what is on screen.
            let frame = webView.layer.presentation()?.frame ?? webView.frame
            webView.layer.removeAllAnimations()
            webView.frame = frame
            webView.layer.cornerRadius = Self.cornerRadius
            drag = (frame, rootView.bounds.size)
            setPageDragging(true)
        case .changed:
            guard let drag else { return }
            webView.frame = MiniplayerCardLayout.dragged(drag.frame, by: recognizer.translation(in: rootView),
                                                         in: rootView.bounds)
        case .ended:
            guard drag != nil else { return }
            corner = MiniplayerCardLayout.corner(releasedAt: CGPoint(x: webView.frame.midX, y: webView.frame.midY),
                                                 velocity: recognizer.velocity(in: rootView), in: rootView.bounds)
            endDrag()
            springToCorner()
            diagnostics.appendLog(script: "watch", level: "info", message: "miniplayer moved to \(corner.rawValue)")
        case .cancelled, .failed:
            guard drag != nil else { return }
            endDrag()
            springToCorner()
        default:
            break
        }
    }

    private func endDrag() {
        guard drag != nil else { return }
        drag = nil
        setPageDragging(false)
    }

    /// The card moves with the finger, so the page needs telling that this is not a tap.
    private func setPageDragging(_ dragging: Bool) {
        webView?.evaluateJavaScript("(function(){try{var m=window.__onlyuMini;if(m&&m.setDragging)m.setDragging(\(dragging));}catch(e){}})()", completionHandler: nil)
    }

    private func springToCorner() {
        let target = frame
        UIView.animate(
            withDuration: 0.35,
            delay: 0,
            usingSpringWithDamping: 0.82,
            initialSpringVelocity: 0,
            options: [.allowUserInteraction, .beginFromCurrentState],
            animations: { self.webView?.frame = target }
        )
    }
}
