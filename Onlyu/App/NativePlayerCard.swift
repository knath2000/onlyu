import SwiftUI

/// The card the player's menus are on, after the YouTube app's: at the bottom of the screen, over a
/// dimmed page. It closes by a tap outside or a drag down.
struct NativePlayerCard<Content: View>: View {
    /// Changes with the page shown, which starts at its top again.
    let page: AnyHashable
    /// False slides the card out; `onClosed` follows.
    @Binding var isOpen: Bool
    let onClosed: () -> Void
    @ViewBuilder let content: Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isShown = false
    @State private var contentHeight: CGFloat = 0
    @GestureState(resetTransaction: Transaction(animation: .easeOut(duration: 0.2))) private var dragged: CGFloat = 0

    private static var header: CGFloat { 20 }
    private static var footer: CGFloat { 8 }

    var body: some View {
        GeometryReader { screen in
            let isWide = screen.size.width > screen.size.height
            let bottom = max(0, 8 - screen.safeAreaInsets.bottom)
            let room = screen.size.height * (isWide ? 1 : 0.6) - Self.header - Self.footer - bottom - (isWide ? 8 : 0)
            let height = min(contentHeight, max(0, room))
            let scrolls = contentHeight > room + 0.5
            let away = height + Self.header + Self.footer + bottom + screen.safeAreaInsets.bottom + 8

            ZStack(alignment: .bottom) {
                Color.black.opacity(isShown ? 0.65 : 0)
                    .ignoresSafeArea()
                    .onTapGesture { isOpen = false }
                    .accessibilityHidden(true)

                VStack(spacing: 0) {
                    Capsule().fill(Color(white: 0.4))
                        .frame(width: 40, height: 4)
                        .padding(.top, 8)
                        .frame(maxWidth: .infinity, minHeight: Self.header, alignment: .top)
                        .contentShape(Rectangle())
                        .gesture(drag, including: scrolls ? .all : .none)
                        .accessibilityHidden(true)
                    ScrollView {
                        content
                            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { measured in
                                if contentHeight == 0 || reduceMotion {
                                    contentHeight = measured
                                } else {
                                    withAnimation(.easeOut(duration: 0.2)) { contentHeight = measured }
                                }
                            }
                    }
                    .id(page)
                    .scrollDisabled(!scrolls)
                    .frame(height: height)
                    .padding(.bottom, Self.footer)
                }
                .frame(width: isWide ? 400 : min(screen.size.width - 16, 480))
                .background(Color(red: 0x21 / 255, green: 0x21 / 255, blue: 0x21 / 255))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                // Ahead of the rows, so that a drag that starts on one doesn't press it.
                .highPriorityGesture(drag, including: scrolls ? .subviews : .all)
                .padding(.bottom, bottom)
                .offset(y: isShown || reduceMotion ? dragged : away)
                .opacity(isShown || !reduceMotion ? 1 : 0)
                .accessibilityElement(children: .contain)
                .accessibilityAddTraits(.isModal)
                .accessibilityAction(.escape) { isOpen = false }
            }
            .frame(width: screen.size.width, height: screen.size.height, alignment: .bottom)
        }
        .onAppear { withAnimation(.easeOut(duration: 0.25)) { isShown = true } }
        .onChange(of: isOpen) { _, open in
            guard !open else { return }
            withAnimation(.easeIn(duration: 0.2)) { isShown = false } completion: { onClosed() }
        }
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: 10, coordinateSpace: .global)
            .updating($dragged) { value, dragged, _ in dragged = max(0, value.translation.height) }
            .onEnded { value in
                if value.translation.height > 80 || value.predictedEndTranslation.height > 200 { isOpen = false }
            }
    }
}

/// The menu's icons, drawn on a 24-point grid. SF Symbols has no close match for most of them.
struct NativePlayerIcon: View {
    enum Kind { case quality, speed, captions, lock, more, loop, voice, audio, native, web, tick }
    let kind: Kind

    var body: some View {
        Group {
            switch kind {
            case .loop: symbol("repeat")
            case .voice: symbol("person.wave.2")
            case .audio: symbol("waveform")
            case .native: symbol("play.rectangle")
            case .web: symbol("globe")
            default:
                ZStack {
                    lines.stroke(style: StrokeStyle(lineWidth: 1.9, lineCap: .round, lineJoin: .round))
                    if kind == .speed { needle.fill() }
                    if kind == .lock { Circle().frame(width: 3.4, height: 3.4).position(x: 12, y: 15.5) }
                }
            }
        }
        .frame(width: 24, height: 24)
        .accessibilityHidden(true)
    }

    private func symbol(_ name: String) -> some View {
        Image(systemName: name).font(.system(size: 18, weight: .medium))
    }

    private var needle: Path {
        Path { path in
            path.move(to: CGPoint(x: 17.2, y: 7.8))
            path.addLine(to: CGPoint(x: 13.6, y: 13.4))
            path.addArc(center: CGPoint(x: 12.2, y: 12.4), radius: 1.8, startAngle: .degrees(35),
                        endAngle: .degrees(235), clockwise: false)
            path.closeSubpath()
        }
    }

    private var lines: Path {
        Path { path in
            func line(_ points: (CGFloat, CGFloat)...) {
                path.move(to: CGPoint(x: points[0].0, y: points[0].1))
                for point in points.dropFirst() { path.addLine(to: CGPoint(x: point.0, y: point.1)) }
            }
            func ring(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat) {
                path.addEllipse(in: CGRect(x: x - radius, y: y - radius, width: radius * 2, height: radius * 2))
            }
            switch kind {
            case .quality:
                line((2, 6.5), (6.5, 6.5)); ring(9, 6.5, 2.5); line((11.5, 6.5), (22, 6.5))
                line((2, 17.5), (12.5, 17.5)); ring(15, 17.5, 2.5); line((17.5, 17.5), (22, 17.5))
            case .speed:
                // Open at the upper right, where the needle points.
                let start = Angle.degrees(-22)
                path.move(to: CGPoint(x: 12 + 10 * cos(start.radians), y: 12 + 10 * sin(start.radians)))
                path.addArc(center: CGPoint(x: 12, y: 12), radius: 10, startAngle: start,
                            endAngle: .degrees(-62), clockwise: false)
            case .captions:
                path.addRoundedRect(in: CGRect(x: 2, y: 3.5, width: 20, height: 17), cornerSize: CGSize(width: 1.5, height: 1.5))
                for x in [6.0, 13.5] {
                    line((x + 4.2, 10.4), (x + 4.2, 9.2), (x, 9.2), (x, 14.8), (x + 4.2, 14.8), (x + 4.2, 13.6))
                }
            case .lock:
                path.addRoundedRect(in: CGRect(x: 4, y: 9.5, width: 16, height: 12), cornerSize: CGSize(width: 1.5, height: 1.5))
                path.move(to: CGPoint(x: 7.7, y: 9.5))
                path.addLine(to: CGPoint(x: 7.7, y: 6.3))
                path.addArc(center: CGPoint(x: 12, y: 6.3), radius: 4.3, startAngle: .degrees(180),
                            endAngle: .degrees(0), clockwise: false)
                path.addLine(to: CGPoint(x: 16.3, y: 9.5))
            case .more:
                // Six soft teeth.
                ring(12, 12, 3)
                for step in 0...72 {
                    let angle = Double(step) * 5 * .pi / 180
                    let radius = 8.9 + 1.3 * cos(6 * (angle + .pi / 2))
                    let point = CGPoint(x: 12 + radius * cos(angle), y: 12 + radius * sin(angle))
                    if step == 0 { path.move(to: point) } else { path.addLine(to: point) }
                }
                path.closeSubpath()
            case .tick:
                line((2.5, 13), (8.3, 18.5), (21, 6))
            case .loop, .voice, .audio, .native, .web: break
            }
        }
    }
}
