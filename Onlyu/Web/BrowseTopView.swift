import UIKit

/// Behind the status bar on the browse page: YouTube's header color while its header shows, and
/// a blur over the feed that fades out just below once the header has scrolled away.
final class BrowseTopView: UIView {
    /// How far the blur reaches below the status bar.
    static let fade: CGFloat = 20

    /// YouTube's header while its search box is open (#212121).
    private static let searchColor = UIColor(red: 33 / 255, green: 33 / 255, blue: 33 / 255, alpha: 1)

    private let solid = UIView()
    private let blur = UIVisualEffectView()
    private let blurMask = GradientView()
    private let dim = GradientView()
    private var headerVisible = true

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        solid.backgroundColor = SkeletonStyle.surfaceColor
        blurMask.set([(UIColor.black, 0), (.black, 0.5), (.clear, 1)])
        blur.mask = blurMask
        dim.set([(SkeletonStyle.surfaceColor.withAlphaComponent(0.7), 0),
                 (SkeletonStyle.surfaceColor.withAlphaComponent(0), 1)])
        dim.alpha = 0
        for view in [blur, dim, solid] { addSubview(view) }
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func layoutSubviews() {
        super.layoutSubviews()
        for view in [blur, dim] { view.frame = bounds }
        blurMask.frame = blur.bounds
        solid.frame = CGRect(x: 0, y: 0, width: bounds.width, height: max(0, bounds.height - Self.fade))
    }

    /// About as long as YouTube's own header animation.
    func setHeader(visible: Bool, mode: String) {
        // At once, like the page's own change.
        switch mode {
        case "searching": solid.backgroundColor = Self.searchColor
        case "shorts": solid.backgroundColor = .black
        default: solid.backgroundColor = SkeletonStyle.surfaceColor
        }
        guard visible != headerVisible else { return }
        headerVisible = visible
        UIView.animate(withDuration: 0.2, delay: 0, options: [.beginFromCurrentState, .curveEaseOut]) {
            self.solid.alpha = visible ? 1 : 0
            self.dim.alpha = visible ? 0 : 1
            // Animating the effect: a partly transparent blur view doesn't draw properly.
            self.blur.effect = visible ? nil : UIBlurEffect(style: .systemUltraThinMaterialDark)
        }
    }

    private final class GradientView: UIView {
        override class var layerClass: AnyClass { CAGradientLayer.self }

        func set(_ stops: [(color: UIColor, location: Double)]) {
            guard let gradient = layer as? CAGradientLayer else { return }
            gradient.colors = stops.map(\.color.cgColor)
            gradient.locations = stops.map { NSNumber(value: $0.location) }
        }
    }
}
