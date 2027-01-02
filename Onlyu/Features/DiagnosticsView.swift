import SwiftUI
import UIKit

/// Hidden diagnostics sheet (three-finger double tap).
/// Phase 1 scope: installed scripts, content-rule state, navigation and recent bridge logs.
/// Grows in Phase 6 with reload/copy/log polish — see docs/PLAN.md.
struct DiagnosticsView: View {
    @ObservedObject var store: DiagnosticsStore
    let onReload: () -> Void
    let onNativeVideoSpike: (String, String) -> Void
    let onNativeVideoSpikeStop: () -> Void
    let currentVideoId: () -> String

    @Environment(\.dismiss) private var dismiss
    @State private var didCopy = false
    @State private var spikeVideoId = ""
    #if ONLYU_NATIVE_VIDEO_SPIKE
    @State private var forcedStart = NativePlayer.forcedForTest
    #endif
    @State private var didPrefillSpikeVideoId = false

    var body: some View {
        NavigationStack {
            List {
                appSection
                scriptsSection
                if !store.stats.isEmpty { statsSection }
                if NativeVideoSpikeFeature.isEnabled {
                    nativeVideoSpikeSection
                }
                navigationSection
                requestsSection
                stallsSection
                logsSection
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Diagnostics")
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                if !didPrefillSpikeVideoId {
                    didPrefillSpikeVideoId = true
                    let current = currentVideoId()
                    if !current.isEmpty { spikeVideoId = current }
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Close") { dismiss() }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        copySnapshot()
                    } label: {
                        Label(didCopy ? "Copied" : "Copy diagnostics", systemImage: didCopy ? "checkmark" : "doc.on.doc")
                    }
                    Button {
                        onReload()
                        dismiss()
                    } label: {
                        Label("Reload", systemImage: "arrow.clockwise")
                    }
                }
            }
        }
    }

    private var appSection: some View {
        Section("App") {
            row("Version", AppInfo.versionString)
            row("Content rules", store.contentRulesDescription)
            row("Page loads", "\(store.pageFinishedCount)")
            row("Session started", store.startedAt.formatted(date: .omitted, time: .standard))
        }
    }

    private var scriptsSection: some View {
        Section {
            ForEach(DiagnosticsStore.expectedScripts, id: \.self) { name in
                HStack {
                    Text(name).font(.callout.monospaced())
                    Spacer()
                    if let state = store.scripts[name] {
                        Text("v\(state.version)" + (state.installCount > 1 ? " ×\(state.installCount)" : ""))
                            .font(.callout.monospaced())
                            .foregroundStyle(Color.green)
                    } else {
                        Text("not installed")
                            .font(.callout)
                            .foregroundStyle(Color.red)
                    }
                }
            }
        } header: {
            Text("Scripts")
        } footer: {
            Text("Injected at document start/end in all frames. ×N means the script announced itself N times (main frame + iframes).")
        }
    }

    private var statsSection: some View {
        Section("Script stats") {
            ForEach(store.stats.keys.sorted(), id: \.self) { name in
                if let entry = store.stats[name] {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(name).font(.callout.monospaced())
                        Text("pruned \(entry.pruned) · blocked \(entry.blocked) · dismissed \(entry.dismissed)" + (entry.ssai ? " · server-side ad seen" : ""))
                            .font(.caption)
                            .foregroundStyle(Color.secondary)
                    }
                }
            }
        }
    }

    private var nativeVideoSpikeSection: some View {
        Section {
            HStack {
                Text("Status").font(.callout)
                Spacer()
                Text(store.nativeVideoStatus)
                    .font(.caption.monospaced())
                    .foregroundStyle(Color.secondary)
                    .multilineTextAlignment(.trailing)
            }
            HStack {
                TextField("Video id", text: $spikeVideoId)
                    .font(.callout.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("Use current") {
                    spikeVideoId = currentVideoId()
                }
                .font(.caption)
                .buttonStyle(.borderless)
            }
            Button("Test H: HLS (native)") {
                onNativeVideoSpike("hls", spikeVideoId)
            }
            #if ONLYU_NATIVE_VIDEO_SPIKE
            Picker("Test X: YouTube's stream", selection: Binding(get: { forcedStart }, set: {
                forcedStart = $0
                NativePlayer.forcedForTest = $0
            })) {
                Text("Normal").tag("")
                Text("Refused").tag("block")
                Text("Slow").tag("slow")
                Text("Page picture").tag("page")
            }
            Button("Test W: start from the page's data (2 min)") {
                onNativeVideoSpike("pagedata", spikeVideoId)
            }
            Button("Test V: VP9 in AVPlayer, all sizes (15 min)") {
                onNativeVideoSpike("clips:1440p60,2160p30,2160p60", spikeVideoId)
            }
            ForEach(LoopbackClipServer.Clip.all, id: \.name) { clip in
                Button("Test V: \(clip.name) only (5 min)") {
                    onNativeVideoSpike("clips:\(clip.name)", spikeVideoId)
                }
            }
            #endif
            Button("Probe formats (log only)") {
                onNativeVideoSpike("probe", spikeVideoId)
            }
            Button("Test A: muxed MP4 (direct AVPlayer)") {
                onNativeVideoSpike("muxed", spikeVideoId)
            }
            Button("Test B: H.264 video + AAC audio (composition)") {
                onNativeVideoSpike("adaptive", spikeVideoId)
            }
            Button("Run A then B (15s each)") {
                onNativeVideoSpike("both", spikeVideoId)
            }
            Button("Test L: local clip (muxed MP4, 15s)") {
                onNativeVideoSpike("local-muxed", spikeVideoId)
            }
            Button("Test L2: local clip (video+audio composition, 15s)") {
                onNativeVideoSpike("local-composition", spikeVideoId)
            }
            Button("Stop native / restore web", role: .destructive) {
                onNativeVideoSpikeStop()
            }
        } header: {
            Text("Native video spike (Phase 0)")
        } footer: {
            Text("Open a video first, then run here. Test H plays YouTube's HLS stream. Test L/L2 use the bundled synthetic clip (no YouTube extraction) to validate the native layer. Close this sheet to watch; reopen with the three-finger double tap to stop. Results are in Recent logs / Copy diagnostics.")
        }
    }

    private var navigationSection: some View {
        Section("Navigation") {
            VStack(alignment: .leading, spacing: 2) {
                Text("Current URL").font(.caption).foregroundStyle(Color.secondary)
                Text(store.currentURL ?? "—").font(.caption.monospaced()).textSelection(.enabled)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text("Last navigation event").font(.caption).foregroundStyle(Color.secondary)
                Text(store.lastNavigationURL ?? "—").font(.caption.monospaced()).textSelection(.enabled)
            }
        }
    }

    private var requestsSection: some View {
        Section {
            row("Network", store.network.state.description)
            Text(store.requestLog.summary())
                .font(.caption2.monospaced())
                .textSelection(.enabled)
        } header: {
            Text("Native requests")
        } footer: {
            Text("Kept across launches. No video IDs or addresses: the tag is a short hash of the IPv6 network and address.")
        }
    }

    private var stallsSection: some View {
        Section {
            Text(store.stallLog.summary())
                .font(.caption2.monospaced())
                .textSelection(.enabled)
        } header: {
            Text("Native waits")
        } footer: {
            Text("Kept across launches. No video IDs or addresses.")
        }
    }

    private var logsSection: some View {
        Section("Recent logs (\(store.logs.count))") {
            if store.logs.isEmpty {
                Text("No bridge logs yet.").foregroundStyle(Color.secondary)
            } else {
                ForEach(store.logs.suffix(60).reversed()) { entry in
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(entry.date.formatted(date: .numeric, time: .standard))  [\(entry.script)] \(entry.level)")
                            .font(.caption2.monospaced())
                            .foregroundStyle(entry.level == "error" ? Color.red : Color.secondary)
                        Text(entry.message)
                            .font(.caption.monospaced())
                    }
                }
            }
        }
    }

    private func row(_ title: String, _ value: String) -> some View {
        HStack {
            Text(title)
            Spacer()
            Text(value)
                .foregroundStyle(Color.secondary)
                .multilineTextAlignment(.trailing)
        }
    }

    private func copySnapshot() {
        UIPasteboard.general.string = store.snapshot()
        didCopy = true
        Task {
            try? await Task.sleep(for: .seconds(1.5))
            didCopy = false
        }
    }
}

#Preview {
    DiagnosticsView(
        store: DiagnosticsStore(),
        onReload: {},
        onNativeVideoSpike: { _, _ in },
        onNativeVideoSpikeStop: {},
        currentVideoId: { "" }
    )
    .preferredColorScheme(.dark)
}
