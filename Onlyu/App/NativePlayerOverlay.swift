import AVKit
import SwiftUI
import UIKit

/// The native player's controls, laid out like the YouTube app's.
struct NativePlayerOverlay: View {
    let model: NativePlayerModel
    weak var controls: NativePlayerControls?

    var body: some View {
        let shown = model.controlsVisible && !model.isLocked
        ZStack {
            PlayerGestures(model: model, controls: controls)
            Color.black.opacity(model.controlsVisible || model.scrubTime != nil ? 0.4 : 0)
                .allowsHitTesting(false)

            if model.isBuffering, !shown { spinner.allowsHitTesting(false) }
            if model.skipFeedback != 0 { skipFeedback }
            if model.isFast { fastPill }

            if shown, model.scrubTime == nil {
                centre
                VStack(spacing: 0) {
                    topRow
                    Spacer(minLength: 0)
                    bottomRow
                }
                .padding(edges)
            }

            VStack(spacing: 4) {
                Spacer(minLength: 0)
                if model.scrubTime != nil { previewBubble }
                if !model.isFullscreen || model.controlsVisible {
                    NativeScrubber(model: model, controls: controls)
                        .frame(height: 22)
                        .padding(.horizontal, model.isFullscreen ? 8 : 0)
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
            RoutePicker().frame(width: 40, height: 40)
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
            Button {
                model.showsRemaining.toggle()
                model.scheduleHide()
            } label: {
                Text(timeText).monospacedDigit().pill()
            }
            .buttonStyle(.plain)
            if let chapter = model.chapter {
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
        .padding(.bottom, 20)
    }

    private var timeText: String {
        let total = NativePlayerModel.clock(model.duration)
        if model.showsRemaining {
            return "-\(NativePlayerModel.clock(model.duration - model.position)) / \(total)"
        }
        return "\(NativePlayerModel.clock(model.position)) / \(total)"
    }

    // MARK: Pieces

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
            let x = gesture.location(in: view).x / max(1, view.bounds.width)
            let side = x < 0.35 ? -1 : x > 0.65 ? 1 : 0
            let gap = Date().timeIntervalSince(lastTapAt)
            // Further taps on the same side keep adding up.
            let adding = side != 0 && side == lastSide && gap < (model.skipFeedback != 0 ? 0.7 : 0.35)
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
            case .began: if !model.isLocked { controls?.holdFast(true) }
            case .ended, .cancelled, .failed: controls?.holdFast(false)
            default: break
            }
        }

        /// Up enters full screen, down leaves it. Anything else scrolls the page.
        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard !model.isLocked, let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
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
