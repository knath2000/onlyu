import SwiftUI

/// The settings, captions and chapters menus, laid out like the YouTube app's.
struct NativePlayerSheetView: View {
    let model: NativePlayerModel
    weak var controls: NativePlayerControls?
    /// The card has slid out.
    let onClosed: () -> Void

    @State private var page: Page
    @State private var isOpen = true

    private enum Page { case settings, quality, advanced, speed, captions, audio, chapters, more }

    static let speeds: [Float] = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]
    private static let grey = Color(white: 0.67)
    private static let blue = Color(red: 0x3E / 255, green: 0xA6 / 255, blue: 1)

    init(sheet: NativePlayerSheet, model: NativePlayerModel, controls: NativePlayerControls?, onClosed: @escaping () -> Void) {
        self.model = model
        self.controls = controls
        self.onClosed = onClosed
        switch sheet {
        case .settings: _page = State(initialValue: .settings)
        case .captions: _page = State(initialValue: .captions)
        case .chapters: _page = State(initialValue: .chapters)
        }
    }

    var body: some View {
        NativePlayerCard(page: page, isOpen: $isOpen, onClosed: onClosed) {
            VStack(alignment: .leading, spacing: 0) {
                switch page {
                case .settings: settings
                case .quality: qualityList
                case .advanced: advancedList
                case .speed: speedList
                case .captions: captionList
                case .audio: audioList
                case .chapters: chapterList
                case .more: more
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .foregroundStyle(Color(white: 0.95))
    }

    private func close() { isOpen = false }

    // MARK: Pages

    @ViewBuilder private var settings: some View {
        if !model.features.isPagePicture {
            row("Quality", .quality, qualityText, opens: .quality)
        } else if !model.highQualities.isEmpty {
            row("Quality", .quality, qualityText, opens: .advanced)
        }
        if model.features.hasSpeed {
            row("Playback speed", .speed, Self.speedText(model.speed), opens: .speed)
        }
        row("Captions", .captions, model.caption.flatMap { name(model.captions, $0) } ?? "Off", opens: .captions)
            .disabled(model.captions.isEmpty)
            .opacity(model.captions.isEmpty ? 0.4 : 1)
        row("Lock screen", .lock) {
            close()
            controls?.setLocked(true)
        }
        row("More", .more, opens: .more)
    }

    @ViewBuilder private var more: some View {
        heading("More")
        if model.features.canLoop {
            row("Loop video", .loop, model.loops ? "On" : "Off") { controls?.setLoop(!model.loops) }
        }
        if model.features.hasVoiceBoost, VoiceBoost.isSupported {
            row("Voice boost", .voice, model.voiceBoost ? "On" : "Off") { controls?.setVoiceBoost(!model.voiceBoost) }
        }
        if model.features.hasAudioTracks, model.audioTracks.count > 1 {
            row("Audio track", .audio, name(model.audioTracks, model.audioTrack) ?? "", opens: .audio)
        }
        row("Always use native player", .native, model.alwaysNative ? "On" : "Off") {
            controls?.setAlwaysNative(!model.alwaysNative)
        }
        row("Use web player", .web) {
            close()
            controls?.useWebPlayer()
        }
    }

    private enum Preset { case auto, higher, saver, advanced }

    private var preset: Preset {
        if model.picksHigher { return .higher }
        if model.quality == 0 { return .auto }
        return model.savesData ? .saver : .advanced
    }

    private var qualityText: String {
        let playing = model.playingHeight > 0 ? " (\(model.playingHeight)p)" : ""
        switch preset {
        case .auto: return "Auto" + playing
        case .higher: return "Higher picture quality" + playing
        case .saver: return "Data saver" + playing
        case .advanced: return model.highQualities.contains(model.quality) ? "\(model.quality)p" : "Up to \(model.quality)p"
        }
    }

    @ViewBuilder private var qualityList: some View {
        heading("Quality for current video", model.playingHeight > 0 ? "\(model.playingHeight)p" : nil)
        choice("Auto (recommended)", "Adjusts to give you the best experience for your\nconditions", preset == .auto) {
            controls?.setQuality(0)
        }
        choice("Higher picture quality", "Uses more data", preset == .higher) { controls?.setHigherQuality() }
        choice("Data saver", "Lower picture quality", preset == .saver) { controls?.setDataSaver() }
            .disabled(model.qualities.isEmpty)
        choice("Advanced", "Select a specific resolution", preset == .advanced, closes: false) { page = .advanced }
        Rectangle().fill(Color(white: 0.19)).frame(height: 1)
            .padding(.horizontal, 15)
            .padding(.top, 5)
        Text("Higher picture quality, 1440p and 2160p are kept for later videos. Other choices only apply to the current video.")
            .font(.system(size: 13))
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 12)
            .padding(.top, 9)
            .padding(.bottom, 6)
    }

    @ViewBuilder private var advancedList: some View {
        heading("Quality for current video", model.playingHeight > 0 ? "\(model.playingHeight)p" : nil)
        choice("Auto", nil, preset == .auto) { controls?.setQuality(0) }
        ForEach(model.highQualities, id: \.self) { height in
            choice("\(height)p", nil, preset == .advanced && model.quality == height) { controls?.setQuality(height) }
        }
        ForEach(model.qualities, id: \.height) { quality in
            choice("Up to \(quality.height)p", nil, preset == .advanced && model.quality == quality.height) {
                controls?.setQuality(quality.height)
            }
        }
    }

    @ViewBuilder private var speedList: some View {
        heading("Playback speed")
        ForEach(Self.speeds, id: \.self) { speed in
            choice(Self.speedText(speed), nil, abs(model.speed - speed) < 0.01) { controls?.setSpeed(speed) }
        }
    }

    @ViewBuilder private var captionList: some View {
        heading("Captions")
        choice("Off", nil, model.caption == nil) { controls?.selectCaption(nil) }
        ForEach(Array(model.captions.enumerated()), id: \.offset) { index, title in
            choice(title, nil, model.caption == index) { controls?.selectCaption(index) }
        }
    }

    @ViewBuilder private var audioList: some View {
        heading("Audio track")
        ForEach(Array(model.audioTracks.enumerated()), id: \.offset) { index, title in
            choice(title, nil, model.audioTrack == index) { controls?.selectAudio(index) }
        }
    }

    private var chapterList: some View {
        ScrollViewReader { proxy in
            VStack(alignment: .leading, spacing: 0) {
                heading("Chapters")
                ForEach(Array(model.chapters.enumerated()), id: \.offset) { index, chapter in
                    let isCurrent = chapter == model.chapter
                    Button {
                        close()
                        controls?.endScrub(at: chapter.start)
                    } label: {
                        HStack(spacing: 12) {
                            Text(NativePlayerModel.clock(chapter.start))
                                .font(.system(size: 14)).monospacedDigit()
                                .foregroundStyle(Self.blue)
                                .frame(minWidth: 52, alignment: .leading)
                            Text(chapter.title).font(.system(size: 16, weight: .semibold)).multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            if isCurrent { Image(systemName: "play.fill").font(.system(size: 12)) }
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 6)
                        .frame(minHeight: 48)
                    }
                    .buttonStyle(CardRowStyle())
                    .accessibilityAddTraits(isCurrent ? .isSelected : [])
                    .id(index)
                }
            }
            .task {
                // Once the card has its height.
                try? await Task.sleep(for: .milliseconds(50))
                if let current = model.chapter, let index = model.chapters.firstIndex(of: current) {
                    proxy.scrollTo(index, anchor: .center)
                }
            }
        }
    }

    // MARK: Parts

    private static func speedText(_ speed: Float) -> String {
        speed == 1 ? "Normal" : "\(speed.formatted())x"
    }

    private func name(_ list: [String], _ index: Int) -> String? {
        list.indices.contains(index) ? list[index] : nil
    }

    private func heading(_ title: String, _ detail: String? = nil) -> some View {
        HStack(spacing: 14) {
            Text(title).font(.system(size: 20, weight: .bold)).fontWidth(.condensed)
            if let detail {
                Text("\u{00B7}").font(.system(size: 16, weight: .bold)).foregroundStyle(Self.grey).accessibilityHidden(true)
                Text(detail).font(.system(size: 16)).foregroundStyle(Self.grey)
            }
        }
        .padding(.horizontal, 12)
        .frame(height: 34)
        .padding(.bottom, 14)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private func row(_ title: String, _ icon: NativePlayerIcon.Kind, _ value: String = "", opens next: Page) -> some View {
        row(title, icon, value, hasChevron: true) { page = next }
    }

    private func row(_ title: String, _ icon: NativePlayerIcon.Kind, _ value: String = "", hasChevron: Bool = false,
                     action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 0) {
                NativePlayerIcon(kind: icon).padding(.trailing, 12)
                Text(title).font(.system(size: 16, weight: .semibold)).lineLimit(1).layoutPriority(1)
                Spacer(minLength: 12)
                Text(value).font(.system(size: 14)).foregroundStyle(Self.grey).lineLimit(1)
                if hasChevron {
                    Image(systemName: "chevron.right")
                        .font(.system(size: value.isEmpty ? 18 : 13, weight: .medium))
                        .padding(.leading, 8)
                        .accessibilityHidden(true)
                }
            }
            .padding(.leading, 16)
            .padding(.trailing, 20)
            .frame(height: 48)
        }
        .buttonStyle(CardRowStyle())
        .accessibilityLabel(title)
        .accessibilityValue(value)
    }

    private func choice(_ title: String, _ subtitle: String?, _ selected: Bool, closes: Bool = true,
                        action: @escaping () -> Void) -> some View {
        Button {
            action()
            if closes { close() }
        } label: {
            HStack(spacing: 12) {
                NativePlayerIcon(kind: .tick).opacity(selected ? 1 : 0)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.system(size: 16, weight: .semibold))
                    if let subtitle { Text(subtitle).font(.system(size: 12)).foregroundStyle(Self.grey) }
                }
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 16)
            .padding(.trailing, 24)
            .padding(.vertical, 8)
            .frame(minHeight: subtitle == nil ? 48 : 54)
        }
        .buttonStyle(CardRowStyle())
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// The whole row takes the tap and lights up under the finger.
private struct CardRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .contentShape(Rectangle())
            .background(Color.white.opacity(configuration.isPressed ? 0.08 : 0))
    }
}
