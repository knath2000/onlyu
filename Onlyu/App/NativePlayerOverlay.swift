import AVKit
import SwiftUI
import UIKit

/// The native player's controls, laid out like the YouTube app's.
struct NativePlayerOverlay: View {
    let model: NativePlayerModel
    weak var controls: NativePlayerControls?

    var body: some View {
        if model.isCard {
            card
        } else if model.features.onlyChevron {
            chevronOnly
        } else {
            player
        }
    }

    /// The chevron's corner, for when everything else belongs to YouTube's own buttons.
    static func chevronArea(_ insets: UIEdgeInsets) -> CGRect {
        CGRect(x: insets.left, y: insets.top, width: 54, height: 46)
    }

    private var chevronOnly: some View {
        button("chevron.down", "Minimise") { controls?.minimise() }
            .background(.black.opacity(0.45), in: Circle())
            .padding(.leading, 6)
            .padding(.top, 2)
            .padding(edges)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .foregroundStyle(.white)
    }

    /// The miniplayer: tap to expand, play or pause, close. Dragging it moves the card.
    private var card: some View {
        ZStack {
            PlayerGestures(model: model, controls: controls)
            HStack(spacing: 28) {
                circle(model.isPlaying ? "pause.fill" : "play.fill", model.isPlaying ? "Pause" : "Play",
                       size: 44, icon: 18) { controls?.togglePlay() }
                circle("xmark", "Close", size: 44, icon: 18) { controls?.closeCard() }
            }
        }
        .foregroundStyle(.white)
    }

    private var player: some View {
        let shown = model.controlsVisible && !model.isLocked
        return ZStack {
            PlayerGestures(model: model, controls: controls)
            Color.black.opacity(model.controlsVisible || model.scrubTime != nil ? 0.4 : 0)
                .allowsHitTesting(false)

            if model.isBuffering, !shown { spinner.allowsHitTesting(false) }
            if model.skipFeedback != 0 { skipFeedback }
            if model.isFast { fastPill }
            if !model.captionText.isEmpty { captions(shown: shown) }

            if shown, model.scrubTime == nil {
                centre
                VStack(spacing: 0) {
                    topRow
                    if model.isFullscreen { titleBlock }
                    Spacer(minLength: 0)
                    if !model.isFullscreen { bottomRow.padding(.bottom, 20) }
                }
                .padding(edges)
            }

            VStack(spacing: 4) {
                Spacer(minLength: 0)
                if model.scrubTime != nil { previewBubble }
                // In full screen the rows around the scrubber keep their place while it is
                // dragged, so it doesn't move under the finger.
                if model.isFullscreen, shown {
                    bottomRow.opacity(model.scrubTime == nil ? 1 : 0)
                }
                if model.features.canSeek, !model.isFullscreen || model.controlsVisible {
                    NativeScrubber(model: model, controls: controls)
                        .frame(height: 22)
                        .padding(.horizontal, model.isFullscreen ? 8 : 0)
                }
                if model.isFullscreen, shown {
                    actionRow.opacity(model.scrubTime == nil ? 1 : 0)
                }
            }
            .padding(edges)

            if model.isLocked, model.controlsVisible { unlockButton }
            if let seconds = model.countdown { upNextCard(seconds) }
        }
        .foregroundStyle(.white)
        .environment(\.colorScheme, .dark)
        .animation(.easeInOut(duration: 0.15), value: model.controlsVisible)
    }

    /// Automatic captions; the stream's own are drawn by the player itself. They move up
    /// while the controls are showing.
    private func captions(shown: Bool) -> some View {
        VStack {
            Spacer(minLength: 0)
            Text(model.captionText)
                .font(.system(size: model.isFullscreen ? 17 : 13, weight: .medium))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(.black.opacity(0.75), in: RoundedRectangle(cornerRadius: 4))
                .padding(.horizontal, 16)
                .padding(.bottom, shown ? (model.isFullscreen ? 116 : 62) : (model.isFullscreen ? 24 : 16))
        }
        .padding(edges)
        .allowsHitTesting(false)
    }

    private var edges: EdgeInsets {
        let insets = model.isFullscreen ? model.insets : .zero
        return EdgeInsets(top: insets.top, leading: insets.left, bottom: insets.bottom, trailing: insets.right)
    }

    // MARK: Rows

    private var topRow: some View {
        HStack(spacing: 2) {
            button("chevron.down", "Minimise") { controls?.minimise() }
            Spacer(minLength: 0)
            Button { controls?.toggleAutoplay() } label: { AutoplaySwitch(isOn: model.autoplay) }
                .buttonStyle(.plain)
                .accessibilityLabel(model.autoplay ? "Autoplay is on" : "Autoplay is off")
            if model.features.hasAirPlay { RoutePicker().frame(width: 40, height: 40) }
            button(model.caption == nil ? "captions.bubble" : "captions.bubble.fill", "Captions") {
                controls?.toggleCaptions()
            }
            .opacity(model.captions.isEmpty ? 0.35 : 1)
            .disabled(model.captions.isEmpty)
            button("gearshape", "Settings") { controls?.showSheet(.settings) }
            button("pip.enter", "Picture in Picture") { controls?.togglePiP() }
                .opacity(model.pipPossible ? 1 : 0.35)
                .disabled(!model.pipPossible)
        }
        .padding(.horizontal, 6)
        .padding(.top, 2)
    }

    private var centre: some View {
        HStack(spacing: 44) {
            circle("backward.end.fill", "Previous", size: 40, icon: 16) { controls?.previousVideo() }
            if model.isBuffering {
                spinner.frame(width: 56, height: 56)
            } else {
                circle(model.hasEnded ? "arrow.counterclockwise" : model.isPlaying ? "pause.fill" : "play.fill",
                       model.hasEnded ? "Replay" : model.isPlaying ? "Pause" : "Play",
                       size: 56, icon: 24) { controls?.togglePlay() }
            }
            circle("forward.end.fill", "Next", size: 40, icon: 16) { controls?.nextVideo() }
        }
    }

    private var bottomRow: some View {
        HStack(spacing: 8) {
            if model.features.isLive {
                liveBadge
            } else {
                Button {
                    model.showsRemaining.toggle()
                    model.scheduleHide()
                } label: {
                    Text(timeText).monospacedDigit().pill()
                }
                .buttonStyle(.plain)
            }
            if model.features.canSeek, let chapter = model.chapter {
                Button { controls?.showSheet(.chapters) } label: {
                    HStack(spacing: 3) {
                        Text(chapter.title).lineLimit(1)
                        Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold))
                    }
                    .pill()
                }
                .buttonStyle(.plain)
            }
            Spacer(minLength: 0)
            button(model.isFullscreen ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
                   model.isFullscreen ? "Exit full screen" : "Full screen") { controls?.toggleFullscreen() }
        }
        .padding(.leading, 10)
        .padding(.trailing, 6)
    }

    // MARK: Full screen

    private var titleBlock: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(model.title).font(.system(size: 16, weight: .semibold)).lineLimit(2)
            Text(model.channel).font(.system(size: 13)).foregroundStyle(.white.opacity(0.7)).lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .allowsHitTesting(false)
    }

    private var actionRow: some View {
        HStack(spacing: 4) {
            action(model.likeState == "like" ? "hand.thumbsup.fill" : "hand.thumbsup", model.counts.likes,
                   model.likeState == "like" ? "Remove like" : "Like") { controls?.rate(true) }
            action(model.likeState == "dislike" ? "hand.thumbsdown.fill" : "hand.thumbsdown", "",
                   model.likeState == "dislike" ? "Remove dislike" : "Dislike") { controls?.rate(false) }
            action("text.bubble", model.counts.comments, "Comments") { controls?.openPanel(.comments) }
            action("bookmark", "", "Save") { controls?.openPanel(.save) }
            action("ellipsis", "", "More") { controls?.openPanel(.more) }
            Spacer(minLength: 0)
            nextThumbnail
        }
        .padding(.horizontal, 8)
        .padding(.bottom, 4)
    }

    private func action(_ symbol: String, _ count: String, _ label: String,
                        action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: symbol).font(.system(size: 19, weight: .medium))
                if !count.isEmpty { Text(count).font(.system(size: 12, weight: .medium)).fixedSize() }
            }
            .padding(.horizontal, 8)
            .frame(minWidth: 40, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    /// What "next" plays: the queue's video, otherwise the page's suggestion.
    @ViewBuilder private var nextThumbnail: some View {
        if let id = model.queuedNext ?? model.upNext?.id {
            Button { controls?.nextVideo() } label: {
                AsyncImage(url: id.isEmpty ? nil : URL(string: "https://i.ytimg.com/vi/\(id)/mqdefault.jpg")) { image in
                    image.resizable().aspectRatio(contentMode: .fill)
                } placeholder: {
                    Image(systemName: "list.and.film").frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .frame(width: 64, height: 36)
                .background(.white.opacity(0.15))
                .clipShape(RoundedRectangle(cornerRadius: 6))
                .overlay(RoundedRectangle(cornerRadius: 6).stroke(.white.opacity(0.6), lineWidth: 1))
                .frame(height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Play next video")
        }
    }

    private var timeText: String {
        let total = NativePlayerModel.clock(model.duration)
        if model.showsRemaining {
            return "-\(NativePlayerModel.clock(model.duration - model.position)) / \(total)"
        }
        return "\(NativePlayerModel.clock(model.position)) / \(total)"
    }

    // MARK: Pieces

    private var liveBadge: some View {
        Text("LIVE")
            .font(.system(size: 12, weight: .bold))
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(Color(red: 0.8, green: 0, blue: 0), in: RoundedRectangle(cornerRadius: 4))
            .frame(height: 28)
            .accessibilityLabel("Live")
    }

    private var spinner: some View {
        ProgressView().progressViewStyle(.circular).controlSize(.large).tint(.white)
    }

    private var previewBubble: some View {
        VStack(spacing: 4) {
            if let image = model.preview {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(width: 144, height: 81)
                    .background(.black)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(.white, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
            }
            if let chapter = model.chapter { Text(chapter.title).font(.caption).lineLimit(1) }
            Text(NativePlayerModel.clock(model.position)).font(.footnote.weight(.semibold)).monospacedDigit()
        }
        .frame(maxWidth: 240)
        .allowsHitTesting(false)
    }

    private var skipFeedback: some View {
        HStack {
            if model.skipFeedback > 0 { Spacer() }
            VStack(spacing: 4) {
                Image(systemName: model.skipFeedback > 0 ? "forward.fill" : "backward.fill")
                Text("\(abs(model.skipFeedback)) seconds").font(.footnote)
            }
            .padding(14)
            .background(.black.opacity(0.45), in: Capsule())
            if model.skipFeedback < 0 { Spacer() }
        }
        .padding(.horizontal, 24)
        .allowsHitTesting(false)
    }

    private var fastPill: some View {
        VStack {
            Label("2x", systemImage: "forward.fill").labelStyle(.titleAndIcon).pill()
                .padding(.top, 8)
            Spacer()
        }
        .padding(edges)
        .allowsHitTesting(false)
    }

    private var unlockButton: some View {
        Button { controls?.setLocked(false) } label: {
            Label("Unlock", systemImage: "lock.fill").pill()
        }
        .buttonStyle(.plain)
    }

    private func upNextCard(_ seconds: Int) -> some View {
        VStack(spacing: 8) {
            Text("Up next in \(seconds)").font(.footnote)
            if let title = model.upNext?.title, !title.isEmpty {
                Text(title).font(.subheadline.weight(.semibold)).lineLimit(2).multilineTextAlignment(.center)
            }
            HStack(spacing: 10) {
                Button { controls?.cancelUpNext() } label: { Text("Cancel").pill() }
                Button { controls?.nextVideo() } label: { Text("Play now").pill() }
            }
            .buttonStyle(.plain)
        }
        .padding(12)
        .frame(maxWidth: 280)
        .background(.black.opacity(0.85), in: RoundedRectangle(cornerRadius: 12))
    }

    private func button(_ symbol: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 18, weight: .medium))
                .frame(width: 40, height: 40)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private func circle(_ symbol: String, _ label: String, size: CGFloat, icon: CGFloat,
                        action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: icon, weight: .semibold))
                .frame(width: size, height: size)
                .background(.black.opacity(0.45), in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

private extension View {
    func pill() -> some View {
        font(.system(size: 12, weight: .medium))
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(.black.opacity(0.5), in: Capsule())
    }
}

private struct AutoplaySwitch: View {
    let isOn: Bool

    var body: some View {
        ZStack(alignment: isOn ? .trailing : .leading) {
            Capsule().fill(.white.opacity(0.35)).frame(width: 34, height: 14)
            Circle()
                .fill(.white)
                .frame(width: 20, height: 20)
                .overlay(Image(systemName: isOn ? "play.fill" : "pause.fill")
                    .font(.system(size: 9))
                    .foregroundStyle(.black))
        }
        .frame(width: 44, height: 40)
        .contentShape(Rectangle())
    }
}

private struct RoutePicker: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView {
        let view = AVRoutePickerView()
        view.tintColor = .white
        view.activeTintColor = .systemBlue
        view.prioritizesVideoDevices = true
        return view
    }

    func updateUIView(_ view: AVRoutePickerView, context: Context) {}
}

/// Taps, holding and swipes on the picture. Under the buttons, which take their own touches.
private struct PlayerGestures: UIViewRepresentable {
    let model: NativePlayerModel
    weak var controls: NativePlayerControls?

    func makeCoordinator() -> Coordinator { Coordinator(model: model, controls: controls) }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.backgroundColor = .clear
        let coordinator = context.coordinator
        view.addGestureRecognizer(UITapGestureRecognizer(target: coordinator, action: #selector(Coordinator.tapped)))
        let press = UILongPressGestureRecognizer(target: coordinator, action: #selector(Coordinator.held))
        press.minimumPressDuration = 0.45
        view.addGestureRecognizer(press)
        let swipe = UIPanGestureRecognizer(target: coordinator, action: #selector(Coordinator.swiped))
        swipe.delegate = coordinator
        view.addGestureRecognizer(swipe)
        view.isMultipleTouchEnabled = true
        view.addGestureRecognizer(UIPinchGestureRecognizer(target: coordinator, action: #selector(Coordinator.pinched)))
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {}

    @MainActor
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        private let model: NativePlayerModel
        private weak var controls: NativePlayerControls?
        private var lastTapAt = Date.distantPast
        /// -1 left third, 1 right third, 0 the middle.
        private var lastSide = 0
        private var feedbackTask: Task<Void, Never>?

        init(model: NativePlayerModel, controls: NativePlayerControls?) {
            self.model = model
            self.controls = controls
        }

        @objc func tapped(_ gesture: UITapGestureRecognizer) {
            guard let view = gesture.view else { return }
            if model.isCard {
                controls?.expandCard()
                return
            }
            let x = gesture.location(in: view).x / max(1, view.bounds.width)
            let side = x < 0.35 ? -1 : x > 0.65 ? 1 : 0
            let gap = Date().timeIntervalSince(lastTapAt)
            // Further taps on the same side keep adding up.
            let adding = model.features.canSeek && side != 0 && side == lastSide && gap < (model.skipFeedback != 0 ? 0.7 : 0.35)
            lastTapAt = Date()
            lastSide = side
            guard !model.isLocked, adding else {
                if model.controlsVisible { model.hideControls() } else { model.showControls() }
                return
            }
            model.hideControls()
            model.skipFeedback = (model.skipFeedback.signum() == side ? model.skipFeedback : 0) + side * 10
            controls?.skip(by: Double(side * 10))
            feedbackTask?.cancel()
            feedbackTask = Task { [model] in
                try? await Task.sleep(for: .milliseconds(700))
                if !Task.isCancelled { model.skipFeedback = 0 }
            }
        }

        @objc func held(_ gesture: UILongPressGestureRecognizer) {
            switch gesture.state {
            case .began: if !model.isLocked, !model.isCard, model.features.hasSpeed { controls?.holdFast(true) }
            case .ended, .cancelled, .failed: controls?.holdFast(false)
            default: break
            }
        }

        /// Spreading fills a landscape screen with the picture; pinching fits it again.
        @objc func pinched(_ gesture: UIPinchGestureRecognizer) {
            guard model.features.canFill, !model.isLocked, gesture.state == .changed else { return }
            if gesture.scale > 1.1 { controls?.setZoomed(true) }
            if gesture.scale < 0.9 { controls?.setZoomed(false) }
        }

        /// Up enters full screen, down leaves it. Anything else scrolls the page.
        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard !model.isLocked, !model.isCard, let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
            let velocity = pan.velocity(in: pan.view)
            guard abs(velocity.y) > abs(velocity.x) else { return false }
            return model.isFullscreen ? velocity.y > 0 : velocity.y < 0
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            other.view is UIScrollView
        }

        @objc func swiped(_ gesture: UIPanGestureRecognizer) {
            guard gesture.state == .ended else { return }
            let moved = gesture.translation(in: gesture.view).y
            if model.isFullscreen, moved > 60 { controls?.setFullscreen(false) }
            if !model.isFullscreen, moved < -30 { controls?.setFullscreen(true) }
        }
    }
}
