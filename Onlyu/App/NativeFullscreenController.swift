import UIKit

/// The full screen view. The player's own view moves in here, so playback doesn't restart.
/// Upright by default; turning the phone gives landscape.
final class NativeFullscreenController: UIViewController {
    var onLayout: ((UIEdgeInsets, _ landscape: Bool) -> Void)?

    init() {
        super.init(nibName: nil, bundle: nil)
        // Over, not instead of, the page: the web view stays in the window and keeps running.
        modalPresentationStyle = .overFullScreen
        modalTransitionStyle = .crossDissolve
        modalPresentationCapturesStatusBarAppearance = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override var prefersStatusBarHidden: Bool { true }
    override var prefersHomeIndicatorAutoHidden: Bool { true }
    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .allButUpsideDown }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        for child in view.subviews { child.frame = view.bounds }
        onLayout?(view.safeAreaInsets, view.bounds.width > view.bounds.height)
    }
}
