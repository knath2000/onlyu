import MediaPlayer
import UIKit

/// The lock screen commands that go to whichever player currently owns playback.
@MainActor
protocol RemotePlaybackHandling: AnyObject {
    func remotePlay()
    func remotePause()
    func remoteToggle()
    func remoteSeek(to position: Double)
    /// Back to the start, playing.
    func remoteRestart()
}

/// The only code that touches `MPRemoteCommandCenter` and `MPNowPlayingInfoCenter`.
///
/// The native audio handoff and the web fallback attach while they can own playback. The
/// native one wins: its commands are routed to it and only its entry is published.
/// Previous and next don't depend on the player, so they go to `onPrevious` / `onNext`.
@MainActor
final class NowPlayingCenter {
    enum Source { case web, native }

    var onNext: (() -> Void)?
    /// Receives the position in the current video.
    var onPrevious: ((Double) -> Void)?

    private weak var web: RemotePlaybackHandling?
    private weak var native: RemotePlaybackHandling?
    private var tokens: [(MPRemoteCommand, Any)] = []

    private var entry: NowPlayingEntry?
    private var entryDate = Date()
    private var writes = NowPlayingWrites()

    private var artworkVideoId = ""
    private var artwork: MPMediaItemArtwork?
    private var artworkTask: Task<Void, Never>?

    private var owner: RemotePlaybackHandling? { native ?? web }

    func attach(_ source: Source, _ handler: RemotePlaybackHandling) {
        switch source {
        case .web: web = handler
        case .native: native = handler
        }
        installTargets()
    }

    func detach(_ source: Source) {
        switch source {
        case .web:
            guard web != nil else { return }
            web = nil
        case .native:
            guard native != nil else { return }
            native = nil
        }
        // The other owner republishes on its next tick.
        guard owner == nil else { return }
        removeTargets()
        clear()
    }

    /// WebKit can wipe our targets when its own video changes, so they are added again.
    func reclaim() {
        guard owner != nil else { return }
        removeTargets()
        installTargets()
        write()
    }

    /// Returns false when another source owns the lock screen. With `interval`, nothing is written while
    /// what iOS has is still right and was written less than that many seconds ago.
    @discardableResult
    func publish(_ newEntry: NowPlayingEntry, from source: Source, interval: TimeInterval = 0) -> Bool {
        switch source {
        case .web: guard web != nil, native == nil else { return false }
        case .native: guard native != nil else { return false }
        }
        entry = newEntry
        entryDate = Date()
        loadArtwork(for: newEntry.videoId)
        // Every time, even with nothing to write: WebKit changes which buttons are enabled when its own
        // video changes state.
        enableCommands()
        guard writes.isDue(newEntry, interval: interval) else { return true }
        write()
        return true
    }

    /// Where the published video is now.
    private var position: Double {
        guard let entry else { return 0 }
        return entry.elapsed + Date().timeIntervalSince(entryDate) * entry.rate
    }

    private func write() {
        guard let entry else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: entry.title.isEmpty ? "Onlyu" : entry.title,
            MPMediaItemPropertyPlaybackDuration: entry.duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: position,
            MPNowPlayingInfoPropertyPlaybackRate: entry.rate,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: entry.defaultRate
        ]
        if !entry.artist.isEmpty { info[MPMediaItemPropertyArtist] = entry.artist }
        if let artwork, artworkVideoId == entry.videoId { info[MPMediaItemPropertyArtwork] = artwork }
        let center = MPNowPlayingInfoCenter.default()
        center.nowPlayingInfo = info
        center.playbackState = entry.rate > 0 ? .playing : .paused
        var written = entry
        written.elapsed = position
        writes.wrote(written)
    }

    private func clear() {
        guard entry != nil else { return }
        entry = nil
        writes.forget()
        let center = MPNowPlayingInfoCenter.default()
        center.nowPlayingInfo = nil
        center.playbackState = .stopped
    }

    // MARK: Commands

    private var commands: [MPRemoteCommand] {
        let center = MPRemoteCommandCenter.shared()
        return [center.playCommand, center.pauseCommand, center.togglePlayPauseCommand,
                center.changePlaybackPositionCommand, center.nextTrackCommand, center.previousTrackCommand]
    }

    private func enableCommands() {
        for command in commands where !command.isEnabled { command.isEnabled = true }
        // Skip-interval buttons would take the place of previous / next.
        let center = MPRemoteCommandCenter.shared()
        for command in [center.skipForwardCommand, center.skipBackwardCommand] where command.isEnabled {
            command.isEnabled = false
        }
    }

    private func installTargets() {
        guard tokens.isEmpty else { return }
        UIApplication.shared.beginReceivingRemoteControlEvents()
        enableCommands()
        let center = MPRemoteCommandCenter.shared()
        add(center.playCommand) { $0.owner?.remotePlay() }
        add(center.pauseCommand) { $0.owner?.remotePause() }
        add(center.togglePlayPauseCommand) { $0.owner?.remoteToggle() }
        add(center.nextTrackCommand) { $0.onNext?() }
        add(center.previousTrackCommand) { $0.onPrevious?($0.position) }
        let seekToken = center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let seek = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            let position = seek.positionTime
            Task { @MainActor in self?.owner?.remoteSeek(to: position) }
            return self == nil ? .commandFailed : .success
        }
        tokens.append((center.changePlaybackPositionCommand, seekToken))
    }

    private func add(_ command: MPRemoteCommand, _ action: @escaping @MainActor (NowPlayingCenter) -> Void) {
        let token = command.addTarget { [weak self] _ in
            Task { @MainActor in
                if let self { action(self) }
            }
            return self == nil ? .commandFailed : .success
        }
        tokens.append((command, token))
    }

    private func removeTargets() {
        for (command, token) in tokens { command.removeTarget(token) }
        tokens.removeAll()
    }

    // MARK: Artwork

    private func loadArtwork(for videoId: String) {
        guard videoId.isYouTubeVideoID, videoId != artworkVideoId else { return }
        artworkVideoId = videoId
        artwork = nil
        artworkTask?.cancel()
        artworkTask = Task { [weak self] in
            // Both are 16:9; only newer uploads have the large one.
            for name in ["maxresdefault", "mqdefault"] {
                guard let url = URL(string: "https://i.ytimg.com/vi/\(videoId)/\(name).jpg"),
                      let (data, response) = try? await URLSession.shared.data(from: url),
                      (response as? HTTPURLResponse)?.statusCode == 200,
                      let image = UIImage(data: data) else { continue }
                guard let self, !Task.isCancelled, self.artworkVideoId == videoId else { return }
                self.artwork = Self.makeArtwork(image)
                self.write()
                return
            }
            // Offline or not available: try again with the next publish.
            if let self, !Task.isCancelled, self.artworkVideoId == videoId {
                try? await Task.sleep(for: .seconds(10))
                if !Task.isCancelled, self.artworkVideoId == videoId { self.artworkVideoId = "" }
            }
        }
    }

    /// MediaPlayer calls the image handler off the main thread, so it must not be main-actor.
    private nonisolated static func makeArtwork(_ image: UIImage) -> MPMediaItemArtwork {
        MPMediaItemArtwork(boundsSize: image.size) { _ in image }
    }
}
