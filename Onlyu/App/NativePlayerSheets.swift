import SwiftUI

/// The settings, captions and chapters sheets.
struct NativePlayerSheetView: View {
    let sheet: NativePlayerSheet
    let model: NativePlayerModel
    weak var controls: NativePlayerControls?
    let close: () -> Void

    static let speeds: [Float] = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]

    var body: some View {
        NavigationStack {
            Group {
                switch sheet {
                case .settings: settings
                case .captions: captionList
                case .chapters: chapterList
                }
            }
            .navigationBarTitleDisplayMode(.inline)
        }
        // Plain white rows, not the blue of ordinary buttons.
        .tint(.white)
        .preferredColorScheme(.dark)
    }

    private var settings: some View {
        List {
            NavigationLink { qualityList } label: {
                row("Quality", "slider.horizontal.3", qualityText)
            }
            NavigationLink { speedList } label: {
                row("Playback speed", "speedometer", Self.speedText(model.speed))
            }
            if !model.captions.isEmpty {
                NavigationLink { captionList } label: {
                    row("Captions", "captions.bubble", model.caption.flatMap { name(model.captions, $0) } ?? "Off")
                }
            }
            if model.audioTracks.count > 1 {
                NavigationLink { audioList } label: {
                    row("Audio track", "waveform", name(model.audioTracks, model.audioTrack) ?? "")
                }
            }
            Toggle(isOn: Binding(get: { model.loops }, set: { controls?.setLoop($0) })) {
                Label("Loop video", systemImage: "repeat")
            }
            .tint(.red)
            Button {
                close()
                controls?.setLocked(true)
            } label: { Label("Lock controls", systemImage: "lock") }
            Toggle(isOn: Binding(get: { model.alwaysNative }, set: { controls?.setAlwaysNative($0) })) {
                Label("Always use native player", systemImage: "play.tv")
            }
            .tint(.red)
            Button {
                close()
                controls?.useWebPlayer()
            } label: { Label("Use web player", systemImage: "globe") }
        }
        .foregroundStyle(.primary)
        .navigationTitle("Settings")
    }

    private var qualityText: String {
        if model.quality == 0 { return "Auto" }
        return model.highQualities.contains(model.quality) ? "\(model.quality)p" : "Up to \(model.quality)p"
    }

    private var qualityList: some View {
        List {
            choice("Auto", model.quality == 0) { controls?.setQuality(0) }
            ForEach(model.highQualities, id: \.self) { height in
                choice("\(height)p", model.quality == height) { controls?.setQuality(height) }
            }
            ForEach(model.qualities, id: \.height) { quality in
                choice("Up to \(quality.height)p", model.quality == quality.height) {
                    controls?.setQuality(quality.height)
                }
            }
        }
        .navigationTitle("Quality")
    }

    private var speedList: some View {
        List(Self.speeds, id: \.self) { speed in
            choice(Self.speedText(speed), abs(model.speed - speed) < 0.01) { controls?.setSpeed(speed) }
        }
        .navigationTitle("Playback speed")
    }

    private var captionList: some View {
        List {
            choice("Off", model.caption == nil) { controls?.selectCaption(nil) }
            ForEach(Array(model.captions.enumerated()), id: \.offset) { index, title in
                choice(title, model.caption == index) { controls?.selectCaption(index) }
            }
        }
        .navigationTitle("Captions")
    }

    private var audioList: some View {
        List(Array(model.audioTracks.enumerated()), id: \.offset) { index, title in
            choice(title, model.audioTrack == index) { controls?.selectAudio(index) }
        }
        .navigationTitle("Audio track")
    }

    private var chapterList: some View {
        ScrollViewReader { proxy in
            List(Array(model.chapters.enumerated()), id: \.offset) { index, chapter in
                Button {
                    close()
                    controls?.endScrub(at: chapter.start)
                } label: {
                    HStack(spacing: 12) {
                        Text(NativePlayerModel.clock(chapter.start))
                            .monospacedDigit()
                            .foregroundStyle(.blue)
                            .frame(minWidth: 52, alignment: .leading)
                        Text(chapter.title).foregroundStyle(.primary)
                        Spacer()
                        if chapter == model.chapter { Image(systemName: "play.fill").font(.caption) }
                    }
                }
                .id(index)
            }
            .onAppear {
                if let current = model.chapter, let index = model.chapters.firstIndex(of: current) {
                    proxy.scrollTo(index, anchor: .center)
                }
            }
        }
        .navigationTitle("Chapters")
    }

    private static func speedText(_ speed: Float) -> String {
        speed == 1 ? "Normal" : "\(speed.formatted())x"
    }

    private func name(_ list: [String], _ index: Int) -> String? {
        list.indices.contains(index) ? list[index] : nil
    }

    private func row(_ title: String, _ symbol: String, _ value: String) -> some View {
        HStack {
            Label(title, systemImage: symbol)
            Spacer()
            Text(value).foregroundStyle(.secondary).lineLimit(1)
        }
    }

    private func choice(_ title: String, _ selected: Bool, action: @escaping () -> Void) -> some View {
        Button {
            action()
            close()
        } label: {
            HStack {
                Text(title).foregroundStyle(.primary)
                Spacer()
                if selected { Image(systemName: "checkmark") }
            }
        }
    }
}
