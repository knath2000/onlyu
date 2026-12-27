import UIKit

/// Colors and pulse shared by the loading skeletons.
enum SkeletonStyle {
    static let surfaceColor = UIColor(red: 0x0F / 255.0, green: 0x0F / 255.0, blue: 0x0F / 255.0, alpha: 1)
    static let boneColor = UIColor(red: 0x24 / 255.0, green: 0x24 / 255.0, blue: 0x24 / 255.0, alpha: 1)
    static let subtleBoneColor = UIColor(red: 0x1A / 255.0, green: 0x1A / 255.0, blue: 0x1A / 255.0, alpha: 1)
    private static let pulseKey = "onlyu.skeleton.pulse"

    static func startPulse(on layer: CALayer) {
        stopPulse(on: layer)
        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 0.55
        pulse.toValue = 1.0
        pulse.duration = 0.95
        pulse.autoreverses = true
        pulse.repeatCount = .infinity
        pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        // Survives a trip to the background while loading.
        pulse.isRemovedOnCompletion = false
        layer.add(pulse, forKey: pulseKey)
    }

    static func stopPulse(on layer: CALayer) {
        layer.removeAnimation(forKey: pulseKey)
    }
}

/// Shown over the browse web view while Home loads (app launch and pull-to-refresh): a skeleton
/// of the feed.
final class HomeLoadingCoverView: UIView {
    private struct Card {
        let thumb = UIView()
        let avatar = UIView()
        let title1 = UIView()
        let title2 = UIView()
        let meta = UIView()
        var views: [UIView] { [thumb, avatar, title1, title2, meta] }
    }

    /// Height of the status bar area the cover also fills; the skeleton starts below it.
    var topInset: CGFloat = 0 {
        didSet { if topInset != oldValue { setNeedsLayout() } }
    }

    private let skeletonContainer = UIView()
    private let headerTitle = UIView()
    private let headerIcons: [UIView] = (0..<2).map { _ in UIView() }
    private let chips: [UIView] = (0..<5).map { _ in UIView() }
    private let cards: [Card] = (0..<4).map { _ in Card() }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = SkeletonStyle.surfaceColor
        clipsToBounds = true
        isAccessibilityElement = true
        accessibilityIdentifier = "home-loading-cover"
        accessibilityLabel = "Loading Home"
        accessibilityViewIsModal = true

        addSubview(skeletonContainer)
        for view in [headerTitle] + headerIcons + chips + cards.flatMap(\.views) {
            view.backgroundColor = SkeletonStyle.boneColor
            view.layer.cornerRadius = 4
            skeletonContainer.addSubview(view)
        }
        for icon in headerIcons { icon.layer.cornerRadius = 12 }
        for chip in chips { chip.layer.cornerRadius = 8 }
        for card in cards {
            card.thumb.backgroundColor = SkeletonStyle.subtleBoneColor
            card.thumb.layer.cornerRadius = 8
            card.avatar.layer.cornerRadius = 18
        }
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func layoutSubviews() {
        super.layoutSubviews()
        skeletonContainer.frame = bounds.inset(by: UIEdgeInsets(top: topInset, left: 0, bottom: 0, right: 0))
        let w = bounds.width
        let pad: CGFloat = 12

        // Header row (48 pt, like the page's own).
        headerTitle.frame = CGRect(x: pad, y: 14, width: 96, height: 20)
        for (i, icon) in headerIcons.enumerated() {
            icon.frame = CGRect(x: w - pad - 24 - CGFloat(i) * 44, y: 12, width: 24, height: 24)
        }

        // Topic chips; the last one runs off the edge.
        var x = pad
        for (chip, width) in zip(chips, [44, 76, 92, 68, 104] as [CGFloat]) {
            chip.frame = CGRect(x: x, y: 56, width: width, height: 32)
            x += width + 8
        }

        var y: CGFloat = 104
        let thumbW = max(0, w - pad * 2)
        let textX = pad + 36 + 12
        let textW = max(0, w - textX - pad)
        for card in cards {
            card.thumb.frame = CGRect(x: pad, y: y, width: thumbW, height: thumbW * 9 / 16)
            y = card.thumb.frame.maxY + 12
            card.avatar.frame = CGRect(x: pad, y: y, width: 36, height: 36)
            card.title1.frame = CGRect(x: textX, y: y + 2, width: textW * 0.88, height: 14)
            card.title2.frame = CGRect(x: textX, y: y + 23, width: textW * 0.56, height: 14)
            card.meta.frame = CGRect(x: textX, y: y + 45, width: textW * 0.68, height: 11)
            y += 56 + 24
        }
    }

    func beginLoading() {
        if UIAccessibility.isReduceMotionEnabled {
            SkeletonStyle.stopPulse(on: skeletonContainer.layer)
        } else {
            SkeletonStyle.startPulse(on: skeletonContainer.layer)
        }
    }

    func endLoading() {
        SkeletonStyle.stopPulse(on: skeletonContainer.layer)
    }
}

/// Native loading surface shown above the watch web view while a video is being opened.
/// Displays a dark watch-page skeleton until the lifecycle probe reports its primary UI and
/// playback are ready — so the page is revealed as a finished screen rather than in
/// YouTube's video-first paint order. It shows no title or thumbnail of the tapped video: those
/// brought zoomed-in portrait crops and scraped duration badges.
final class WatchLoadingCoverView: UIView {
    private let skeletonContainer = UIView()
    private let playerBox = UIView()
    private let titleLine1 = UIView()
    private let titleLine2 = UIView()
    private let metaLine = UIView()
    private let avatarCircle = UIView()
    private let channelLine = UIView()
    private let subscribePill = UIView()
    private let actionPills: [UIView] = (0..<4).map { _ in UIView() }
    private let commentsCard = UIView()
    private let commentsLine1 = UIView()
    private let commentsLine2 = UIView()
    private let upNextThumb1 = UIView()
    private let upNextTitle1a = UIView()
    private let upNextTitle1b = UIView()
    private let upNextThumb2 = UIView()
    private let upNextTitle2a = UIView()
    private let upNextTitle2b = UIView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = SkeletonStyle.surfaceColor
        clipsToBounds = true
        isUserInteractionEnabled = true
        accessibilityIdentifier = "watch-loading-cover"
        accessibilityLabel = "Loading video"

        skeletonContainer.backgroundColor = .clear
        skeletonContainer.clipsToBounds = true
        addSubview(skeletonContainer)

        playerBox.backgroundColor = SkeletonStyle.subtleBoneColor
        skeletonContainer.addSubview(playerBox)

        let bones: [(UIView, CGFloat)] = [
            (titleLine1, 4), (titleLine2, 4), (metaLine, 4),
            (channelLine, 4), (subscribePill, 16),
            (commentsLine1, 4), (commentsLine2, 4),
            (upNextThumb1, 8), (upNextTitle1a, 4), (upNextTitle1b, 4),
            (upNextThumb2, 8), (upNextTitle2a, 4), (upNextTitle2b, 4),
        ]
        for (view, radius) in bones {
            view.backgroundColor = SkeletonStyle.boneColor
            view.layer.cornerRadius = radius
            skeletonContainer.addSubview(view)
        }

        avatarCircle.backgroundColor = SkeletonStyle.boneColor
        avatarCircle.clipsToBounds = true
        skeletonContainer.addSubview(avatarCircle)

        for pill in actionPills {
            pill.backgroundColor = SkeletonStyle.boneColor
            pill.layer.cornerRadius = 16
            skeletonContainer.addSubview(pill)
        }

        commentsCard.backgroundColor = SkeletonStyle.subtleBoneColor
        commentsCard.layer.cornerRadius = 12
        skeletonContainer.addSubview(commentsCard)
        skeletonContainer.bringSubviewToFront(commentsLine1)
        skeletonContainer.bringSubviewToFront(commentsLine2)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func layoutSubviews() {
        super.layoutSubviews()
        skeletonContainer.frame = bounds
        let w = bounds.width
        let pad: CGFloat = 12
        let contentW = max(0, w - pad * 2)

        // 16:9 player placeholder pinned at top.
        let playerH = w * 9.0 / 16.0
        playerBox.frame = CGRect(x: 0, y: 0, width: w, height: playerH)

        var y = playerH + 14
        // Title + views/date meta lines.
        titleLine1.frame = CGRect(x: pad, y: y, width: contentW * 0.90, height: 16)
        y += 23
        titleLine2.frame = CGRect(x: pad, y: y, width: contentW * 0.58, height: 16)
        y += 25
        metaLine.frame = CGRect(x: pad, y: y, width: contentW * 0.44, height: 12)
        y += 26

        // Channel avatar + name + subscribe pill.
        let avatarSize: CGFloat = 34
        avatarCircle.frame = CGRect(x: pad, y: y, width: avatarSize, height: avatarSize)
        avatarCircle.layer.cornerRadius = avatarSize / 2
        let subW: CGFloat = 92
        subscribePill.frame = CGRect(x: w - pad - subW, y: y + 1, width: subW, height: 32)
        let chanX = pad + avatarSize + 10
        let chanW = max(0, subscribePill.frame.minX - chanX - 12)
        channelLine.frame = CGRect(x: chanX, y: y + 10, width: min(chanW, contentW * 0.42), height: 14)
        y += avatarSize + 16

        // Action chips row.
        let pillWidths: [CGFloat] = [96, 76, 78, 72]
        var px = pad
        for (pill, pw) in zip(actionPills, pillWidths) {
            let clamped = min(pw, max(0, w - pad - px))
            pill.frame = CGRect(x: px, y: y, width: clamped, height: 32)
            pill.isHidden = clamped < 36
            px += pw + 8
        }
        y += 32 + 16

        // Comments preview card.
        commentsCard.frame = CGRect(x: pad, y: y, width: contentW, height: 68)
        commentsLine1.frame = CGRect(x: pad + 12, y: y + 16, width: contentW * 0.32, height: 12)
        commentsLine2.frame = CGRect(x: pad + 12, y: y + 38, width: contentW * 0.72, height: 12)
        y += 68 + 18

        // Up-next video list placeholders.
        let thumbW = contentW
        let thumbH = thumbW * 9.0 / 16.0
        upNextThumb1.frame = CGRect(x: pad, y: y, width: thumbW, height: thumbH)
        y += thumbH + 10
        upNextTitle1a.frame = CGRect(x: pad, y: y, width: contentW * 0.80, height: 14)
        y += 20
        upNextTitle1b.frame = CGRect(x: pad, y: y, width: contentW * 0.48, height: 12)
        y += 26

        upNextThumb2.frame = CGRect(x: pad, y: y, width: thumbW, height: thumbH)
        y += thumbH + 10
        upNextTitle2a.frame = CGRect(x: pad, y: y, width: contentW * 0.74, height: 14)
        y += 20
        upNextTitle2b.frame = CGRect(x: pad, y: y, width: contentW * 0.42, height: 12)
    }

    func beginLoading() {
        SkeletonStyle.startPulse(on: skeletonContainer.layer)
    }

    func endLoading() {
        SkeletonStyle.stopPulse(on: skeletonContainer.layer)
    }
}
