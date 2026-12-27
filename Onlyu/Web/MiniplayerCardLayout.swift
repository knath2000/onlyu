import CoreGraphics

/// Where the miniplayer card rests. No UIKit, so `scripts/tests/browser` runs it on the Mac.
enum MiniplayerCardLayout {
    enum Corner: String, CaseIterable {
        case topLeft, topRight, bottomLeft, bottomRight

        var isLeft: Bool { self == .topLeft || self == .bottomLeft }
        var isTop: Bool { self == .topLeft || self == .topRight }
    }

    private static let margin: CGFloat = 12
    /// Room for YouTube's header above a card in a top corner.
    private static let headerClearance: CGFloat = 48
    /// Seconds of travel a flick adds, as with scroll deceleration.
    private static let carry: CGFloat = 0.099

    /// The card in root-view coordinates: just above the native tab bar (the root view itself
    /// already sits above the bar) or below the header.
    static func frame(in bounds: CGRect, insets: (top: CGFloat, left: CGFloat, bottom: CGFloat, right: CGFloat),
                      corner: Corner) -> CGRect {
        let landscape = bounds.width > bounds.height
        let width = landscape ? min(bounds.width * 0.34, 280) : min(bounds.width * 0.58, 300)
        let height = width * 9 / 16
        let left = max(margin, insets.left)
        let right = max(margin, insets.right)
        let top = margin + max(0, insets.top) + headerClearance
        let bottom = margin + max(0, insets.bottom)
        return CGRect(x: corner.isLeft ? left : bounds.width - right - width,
                      y: corner.isTop ? top : bounds.height - bottom - height,
                      width: width, height: height)
    }

    /// The corner a released card goes to: the one nearest to where it would have drifted.
    static func corner(releasedAt center: CGPoint, velocity: CGPoint, in bounds: CGRect) -> Corner {
        let isLeft = center.x + velocity.x * carry < bounds.midX
        let isTop = center.y + velocity.y * carry < bounds.midY
        if isTop { return isLeft ? .topLeft : .topRight }
        return isLeft ? .bottomLeft : .bottomRight
    }

    /// A dragged card, kept inside `bounds`.
    static func dragged(_ start: CGRect, by translation: CGPoint, in bounds: CGRect) -> CGRect {
        var frame = start.offsetBy(dx: translation.x, dy: translation.y)
        frame.origin.x = min(max(frame.origin.x, bounds.minX), bounds.maxX - frame.width)
        frame.origin.y = min(max(frame.origin.y, bounds.minY), bounds.maxY - frame.height)
        return frame
    }
}
