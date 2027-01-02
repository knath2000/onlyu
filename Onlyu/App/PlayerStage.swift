import SwiftUI
import UIKit
import WebKit

/// Holds a player's picture and controls. While `onlyCorner` is set, touches outside the chevron's
/// corner go to what is underneath.
final class PlayerContainer: UIView {
    var onlyCorner: (() -> CGRect?)?

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        if let corner = onlyCorner?() { return corner.contains(point) }
        return super.point(inside: point, with: event)
    }
}

/// Where a player is shown: on its place in the watch page, over the whole miniplayer card, or in full
/// screen, and the menus over it. Shared by `NativePlayer` and `PagePlayer`; it knows nothing of playback.
@MainActor
final class PlayerStage {
    private let webView: () -> WKWebView?
    private let identifier: String
    private(set) var container: PlayerContainer?
    private var overlay: UIHostingController<NativePlayerOverlay>?
    private weak var parent: UIViewController?
    private weak var sheet: UIViewController?
    private var isCard = false
    /// The player's place on the page, in the scroll view's coordinates.
    var rect = CGRect.zero

    private var fullscreen: NativeFullscreenController? {
        didSet {
            guard (fullscreen == nil) != (oldValue == nil) else { return }
            onFullscreenChange?()
        }
    }
    var onFullscreenChange: (() -> Void)?
    var isFullscreen: Bool { fullscreen != nil }

    init(identifier: String, webView: @escaping () -> WKWebView?) {
        self.identifier = identifier
        self.webView = webView
    }

    /// Where the player is on a watch page at rest, until the page says so itself: across the
    /// screen, below YouTube's header.
    static func expectedRect(width: CGFloat) -> CGRect {
        CGRect(x: 0, y: 48, width: width, height: (width * 9 / 16).rounded())
    }

    /// `picture` goes under the controls. Without one the controls are clear, over the page.
    /// False if there is nowhere to show them.
    func open(model: NativePlayerModel, controls: NativePlayerControls, picture: UIView?) -> Bool {
        guard let webView = webView(), let parent = Self.viewController(of: webView) else { return false }
        let overlay = UIHostingController(rootView: NativePlayerOverlay(model: model, controls: controls))
        overlay.safeAreaRegions = []
        overlay.view.backgroundColor = .clear

        let container = PlayerContainer(frame: rect)
        container.backgroundColor = picture == nil ? .clear : .black
        container.clipsToBounds = true
        container.accessibilityIdentifier = identifier
        for view in [picture, overlay.view].compactMap({ $0 }) {
            view.frame = container.bounds
            view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            container.addSubview(view)
        }
        parent.addChild(overlay)
        webView.scrollView.addSubview(container)
        overlay.didMove(toParent: parent)
        self.overlay = overlay
        self.container = container
        self.parent = parent
        isCard = false
        return true
    }

    func close() {
        closeSheet()
        overlay?.willMove(toParent: nil)
        overlay?.view.removeFromSuperview()
        overlay?.removeFromParent()
        container?.removeFromSuperview()
        fullscreen?.dismiss(animated: false)
        fullscreen = nil
        container = nil
        overlay = nil
        isCard = false
    }

    // MARK: Place

    /// The player moved or changed size on the page. False if the page didn't say where it is.
    @discardableResult
    func place(_ message: NativePlayerMessage) -> Bool {
        guard let x = message.x, let y = message.y, let width = message.width, let height = message.height,
              width > 1, height > 1, let webView = webView() else { return false }
        let viewport = message.viewportWidth ?? 0
        let scale = viewport > 1 ? webView.bounds.width / CGFloat(viewport) : 1
        rect = CGRect(x: CGFloat(x) * scale, y: CGFloat(y) * scale,
                      width: CGFloat(width) * scale, height: CGFloat(height) * scale)
        layout()
        return true
    }

    private func layout() {
        // In full screen, or on the card, the player belongs to that view.
        guard fullscreen == nil, !isCard, let container else { return }
        container.frame = rect
        container.superview?.bringSubviewToFront(container)
    }

    /// Between the page and the whole card.
    func setCard(_ card: Bool) {
        guard let container, let webView = webView() else { return }
        isCard = card
        container.removeFromSuperview()
        if card {
            closeSheet()
            webView.addSubview(container)
            container.frame = webView.bounds
            container.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        } else {
            container.autoresizingMask = []
            webView.scrollView.addSubview(container)
            layout()
        }
    }

    // MARK: Full screen

    /// `page`: the web view itself goes along, under the controls. False if it can't be shown.
    func enterFullscreen(page: WKWebView? = nil, onLayout: @escaping (UIEdgeInsets, Bool) -> Void) -> Bool {
        guard fullscreen == nil, let container, let overlay, var top = parent else { return false }
        while let presented = top.presentedViewController { top = presented }
        let screen = NativeFullscreenController()
        screen.onLayout = onLayout
        fullscreen = screen
        if let page { screen.view.addSubview(page) }
        move(overlay, container: container, to: screen, in: screen.view)
        for child in screen.view.subviews { child.frame = screen.view.bounds }
        top.present(screen, animated: true)
        return true
    }

    /// `returnPage` puts the web view back where it was, before the controls go back on it.
    func leaveFullscreen(returnPage: (() -> Void)? = nil) -> Bool {
        guard let screen = fullscreen, let container, let overlay, let parent, let webView = webView() else { return false }
        fullscreen = nil
        returnPage?()
        move(overlay, container: container, to: parent, in: webView.scrollView)
        layout()
        screen.dismiss(animated: true)
        return true
    }

    private func move(_ overlay: UIViewController, container: UIView, to parent: UIViewController, in view: UIView) {
        overlay.willMove(toParent: nil)
        // Out of the old hierarchy first: UIKit refuses a child whose view is still under another.
        container.removeFromSuperview()
        overlay.removeFromParent()
        parent.addChild(overlay)
        view.addSubview(container)
        overlay.didMove(toParent: parent)
    }

    // MARK: Menus

    func showSheet(_ kind: NativePlayerSheet, model: NativePlayerModel, controls: NativePlayerControls) {
        guard sheet == nil, var top = parent else { return }
        while let presented = top.presentedViewController { top = presented }
        // The card slides in and out by itself, so UIKit's own animations are off.
        let view = NativePlayerSheetView(sheet: kind, model: model, controls: controls) { [weak self] in
            self?.closeSheet()
        }
        let controller = UIHostingController(rootView: view)
        controller.modalPresentationStyle = .overFullScreen
        controller.overrideUserInterfaceStyle = .dark
        controller.view.backgroundColor = .clear
        sheet = controller
        top.present(controller, animated: false)
    }

    func closeSheet() {
        sheet?.dismiss(animated: false)
        sheet = nil
    }

    private static func viewController(of view: UIView) -> UIViewController? {
        var responder: UIResponder? = view
        while let current = responder {
            if let controller = current as? UIViewController { return controller }
            responder = current.next
        }
        return view.window?.rootViewController
    }
}
