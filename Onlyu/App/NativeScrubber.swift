import SwiftUI
import UIKit

/// The red progress bar. A `UIControl`, so dragging it doesn't scroll the watch page.
final class ScrubberControl: UIControl {
    var duration: Double = 0 { didSet { if duration != oldValue { setNeedsDisplay() } } }
    var value: Double = 0 { didSet { redrawIfMoved() } }
    var buffered: Double = 0 { didSet { redrawIfMoved() } }
    var chapterStarts: [Double] = [] { didSet { if chapterStarts != oldValue { setNeedsDisplay() } } }
    var showsThumb = true { didSet { if showsThumb != oldValue { setNeedsDisplay() } } }
    /// Where the two ends were drawn, in pixels, and whether as being dragged.
    private var drawn: (value: Int, buffered: Int, dragged: Bool)?

    var onBegan: (() -> Void)?
    var onChanged: ((Double) -> Void)?
    var onEnded: ((Double) -> Void)?

    private static let thumbRadius: CGFloat = 6.5

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
        contentMode = .redraw
        isAccessibilityElement = true
        accessibilityLabel = "Video position"
        accessibilityTraits = .adjustable
        accessibilityIdentifier = "onlyu-native-scrubber"
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private var ends: (value: Int, buffered: Int, dragged: Bool) {
        let pixels = duration > 0 ? Double(bounds.width * max(1, traitCollection.displayScale)) / duration : 0
        func pixel(_ time: Double) -> Int { time.isFinite ? Int(min(max(time, 0), max(duration, 0)) * pixels) : 0 }
        return (pixel(value), pixel(buffered), isTracking)
    }

    /// In a long video most updates don't move the bar by a pixel, and drawing it over the picture costs power.
    private func redrawIfMoved() {
        if let drawn, drawn == ends { return }
        setNeedsDisplay()
    }

    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        !(gestureRecognizer is UIPanGestureRecognizer)
    }

    private func time(of touch: UITouch) -> Double {
        let inset = Self.thumbRadius
        let width = max(1, bounds.width - inset * 2)
        return Double(min(max(0, touch.location(in: self).x - inset), width) / width) * duration
    }

    override func beginTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
        guard duration > 0 else { return false }
        onBegan?()
        value = time(of: touch)
        onChanged?(value)
        return true
    }

    override func continueTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
        value = time(of: touch)
        onChanged?(value)
        return true
    }

    override func endTracking(_ touch: UITouch?, with event: UIEvent?) { onEnded?(value) }
    override func cancelTracking(with event: UIEvent?) { onEnded?(value) }

    override func accessibilityIncrement() { onEnded?(min(duration, value + 10)) }
    override func accessibilityDecrement() { onEnded?(max(0, value - 10)) }

    override func draw(_ rect: CGRect) {
        drawn = ends
        let inset = showsThumb ? Self.thumbRadius : 0
        let width = bounds.width - inset * 2
        let thick: CGFloat = isTracking ? 5 : 3
        let y = showsThumb ? bounds.height - 8 : bounds.height - 1.5
        func x(_ time: Double) -> CGFloat {
            duration > 0 ? inset + width * CGFloat(min(max(time / duration, 0), 1)) : inset
        }
        // Chapters are separated by gaps.
        var edges = chapterStarts.filter { $0 > 0 && $0 < duration }.sorted()
        edges.insert(0, at: 0)
        edges.append(max(duration, 0.001))
        for (start, end) in zip(edges, edges.dropFirst()) {
            let from = duration > 0 ? x(start) : inset
            let to = duration > 0 ? x(end) - (end < duration ? 2 : 0) : inset + width
            guard to > from else { continue }
            func bar(_ upTo: CGFloat, _ color: UIColor) {
                let end = min(to, upTo)
                guard end > from else { return }
                color.setFill()
                UIRectFill(CGRect(x: from, y: y - thick / 2, width: end - from, height: thick))
            }
            bar(to, UIColor(white: 1, alpha: 0.28))
            bar(x(buffered), UIColor(white: 1, alpha: 0.45))
            bar(x(value), .systemRed)
        }
        guard showsThumb else { return }
        let radius = isTracking ? Self.thumbRadius + 1.5 : Self.thumbRadius
        UIColor.systemRed.setFill()
        UIBezierPath(ovalIn: CGRect(x: x(value) - radius, y: y - radius, width: radius * 2, height: radius * 2)).fill()
    }
}

struct NativeScrubber: UIViewRepresentable {
    let model: NativePlayerModel
    weak var controls: NativePlayerControls?

    func makeUIView(context: Context) -> ScrubberControl {
        let control = ScrubberControl()
        control.onBegan = { [weak controls] in controls?.beginScrub() }
        control.onChanged = { [weak controls] time in controls?.scrub(to: time) }
        control.onEnded = { [weak controls] time in controls?.endScrub(at: time) }
        return control
    }

    func updateUIView(_ control: ScrubberControl, context: Context) {
        control.duration = model.duration
        if !control.isTracking { control.value = model.position }
        control.buffered = model.buffered
        control.chapterStarts = model.chapters.map(\.start)
        control.showsThumb = model.controlsVisible && !model.isLocked
        control.isUserInteractionEnabled = control.showsThumb
    }
}
